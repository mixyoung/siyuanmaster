import type * as kernel from "siyuan/kernel";
import { AuditStore } from "./audit";
import { actionName, runOfficial } from "./official-dispatch";
import { actions, describe, domains, domainSchema, domainTools, stockTools, versions, workflows, type StockTool } from "./official-contract";
import { TOOL_ACTIONS, TOOL_NAMES, PRODUCT_VERSION } from "./generated/capabilities";
import { discoverNotes, indexedSearch, inspectNote } from "./combined-reads";
import { blockOriginals, dailyInfo, exactId, localRows, ReadActionError } from "./native-reads";
import { attachmentPayload, insertContent, movedParagraphMatches, NativeWriteError, uploadAttachment } from "./native-writes";
import { database, databaseOperations } from "./controlled-database";
import { digest, exposedStockTools, ExtensionFailure, object, only, waitReadback, type Extension } from "./extension-contract";
import { query } from "./scoped-query";
import { media, fileExport, UploadStore } from "./managed-media";
import { docHistory, templates, workspace } from "./templates-versions";
import {
  clonePolicy,
  computePolicyFingerprint,
  DEFAULT_POLICY,
  isNotebookAllowed,
  normalizePolicy,
} from "./config";
import { isAlreadyTaggedOnce, TAGGED_ONCE_ATTR } from "./migration";
import { PolicyStorage, type PolicySnapshot } from "./policy-storage";
import {
  attachBlockStateHashes,
  blockDisplayText,
  buildOutline,
  mapWithConcurrency,
  resolveDocumentPath,
  windowBlocks,
  type BlockRow,
} from "./document-access";
import { EditBlockError, performEditBlock } from "./edit-block";
import { buildDocumentTree } from "./document-tree";
import { matchesDocumentReadback } from "./document-readback";
import {
  assertSiyuanId,
  BlockRecord,
  DocumentContext,
  escapeSqlLiteral,
  KernelApiClient,
  UnsupportedKernelEndpoint,
  normalizeDocumentTitle,
} from "./kernel-api";
import {
  findWikiCandidates,
  KnowledgeRegistryError,
  KnowledgeRegistryStore,
  KNOWLEDGE_ROLES,
  SOURCE_STATES,
  refreshAccessibleKnowledgeRegistry,
  summarizeKnowledgeRegistry,
  WIKI_PAGE_TYPES,
  type KnowledgeRole,
  type KnowledgeRegistry,
  type SourceState,
  type WikiPageType,
} from "./knowledge-registry";
import {
  CREATION_GATE_DECISIONS,
  INGEST_DISCOVERY_STATES,
  IngestPlanError,
  planSourceIngest,
  type CreationGateDecision,
  type IngestDiscoveryState,
} from "./ingest-plan";
import {
  PDF_CONVERTERS,
  PDF_TEXT_PROFILES,
  validatePdfConversion,
  type PdfConverter,
  type PdfTextProfile,
} from "./pdf-conversion";
import {
  listWikiTemplates,
  renderWikiTemplate,
  validateWikiTemplate,
  WIKI_EVIDENCE_STATUSES,
  WIKI_STATUSES,
  WIKI_TEMPLATE_LOCALES,
  type WikiEvidenceStatus,
  type WikiStatus,
  type WikiTemplateLocale,
} from "./wiki-template";
import { CoverageStore } from "./coverage-store";
import {
  buildSearchDocumentPageSql,
  buildSearchMatchedBlocksSql,
  decodeSearchCursor,
  encodeSearchCursor,
  pickBestMatchPerDocument,
  type SearchMatchRow,
} from "./notes-search";
import {
  computeAccessFingerprint,
  computeScopeFingerprint,
  documentComplete,
  MAX_SCOPE_DOCUMENTS,
  SCOPE_NEXT_DOCUMENTS,
  SCOPE_STATUS_DOCUMENTS,
  scopeComplete,
  scopeCounts,
  slicePage,
  type ScopeMember,
  type ScopeSession,
} from "./scope-read";
import {
  evaluateOperation,
  normalizeTags,
  parseTaggingRequest,
  planTags,
  type ControlledOperation,
  type TaggableOperation,
} from "./policy-engine";
import {
  documentDirectory,
  documentParentDirectory,
  documentParentId,
  isSameOrDescendantPath,
  joinHumanPath,
  previewMatchesCurrent,
  replaceHumanPathTitle,
  snapshotDocument,
  STRUCTURE_PREVIEW_TTL_MS,
  type MovePreview,
  type NotebookManagementPreview,
  type NotebookCreatePreview,
  type RenamePreview,
  type StructurePreview,
  type BlockStructurePreview,
  type ExtensionPreview,
  type StructureSnapshot,
  type StructureTagging,
} from "./structure-safety";
import type {
  AuditEntry,
  NotebookSummary,
  PluginPolicy,
} from "./types";
import {
  computeContentHash,
  runWriteTransaction,
} from "./write-transaction";

const MAX_MARKDOWN_LENGTH = 1_000_000;
const extensionOperations: Record<string,{read?:string[];write?:string[]}> = {
  query:{read:["schema","select"]},
  database:databaseOperations,
  image:{read:["list","analyze","ocr"],write:["generate"]},
  pdf:{read:["list","preview"],write:["extract"]},
  attachment:{read:["stat","read","status","unused"],write:["part","finish","abort","clean"]},
  template:{read:["search","get","render"],write:["create","save_as","update","remove"]},
  history:{read:["list","get","diff"],write:["create","rollback"]},
  snapshot:{read:["list","search","diff","file_list","file_get","file_open"],write:["create","tag","untag","file_export","file_rollback","checkout"]},
  sync:{read:["status"],write:["perform","upload","download"]},
  export_file:{write:["docx","md-zip","sy"]},
};
const STRUCTURE_VERIFY_TIMEOUT_MS = 5000;
const STRUCTURE_VERIFY_DELAY_MS = 250;
const STRUCTURE_VERIFY_ATTEMPTS =
  Math.ceil(STRUCTURE_VERIFY_TIMEOUT_MS / STRUCTURE_VERIFY_DELAY_MS) + 1;

class PolicyViolation extends Error {
  constructor(
    readonly code:
      | "operation_denied"
      | "confirmation_required"
      | "notebook_denied"
      | "tag_decision_required"
      | "preview_expired"
      | "state_changed"
      | "name_conflict"
      | "invalid_request"
      | "capability_unavailable"
      /** Write call errored or readback failed: the write may have been
       * applied. Callers must read back and must not auto-retry. */
      | "outcome_unknown"
      /** Write executed but post-write verification failed. */
      | "verification_failed",
    message: string,
  ) {
    super(message);
  }
}

interface ToolRunMetadata {
  documentId?: string;
  notebookId?: string;
  targetNotebookId?: string;
  sessionId?: string;
  confirmed?: boolean;
  contentLength?: number;
  preview?: boolean;
  crossNotebook?: boolean;
}

function boundedInteger(
  value: unknown,
  fallback: number,
  minimum: number,
  maximum: number,
): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return fallback;
  }
  return Math.min(maximum, Math.max(minimum, Math.round(value)));
}

function optionalBoundedInteger(value: unknown, label: string, minimum: number, maximum: number): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "number" || !Number.isInteger(value) || value < minimum || value > maximum) {
    throw new PolicyViolation("invalid_request", `${label} must be an integer from ${minimum} to ${maximum}`);
  }
  return value;
}

function stringInput(
  value: unknown,
  label: string,
  options: { allowEmpty?: boolean; maxLength?: number } = {},
): string {
  if (typeof value !== "string") {
    throw new PolicyViolation("invalid_request", `${label} is required`);
  }
  const result = value;
  if (!options.allowEmpty && !result.trim()) {
    throw new PolicyViolation(
      "invalid_request",
      `${label} must not be empty`,
    );
  }
  if (
    options.maxLength !== undefined &&
    result.length > options.maxLength
  ) {
    throw new PolicyViolation(
      "invalid_request",
      `${label} must not exceed ${options.maxLength} characters`,
    );
  }
  return result;
}

function splitStoredTags(value: unknown): string[] {
  if (typeof value !== "string") {
    return [];
  }
  // The length limit on new suggestions must not hide existing long tags.
  return [...new Set(value.split(/[,，\n]/).map(t => t.trim().replace(/^#+|#+$/g, "")).filter(Boolean))];
}

function optionalString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim()
    ? value.trim()
    : undefined;
}

function stringArrayInput(
  value: unknown,
  label: string,
  maximumItems: number,
  maximumLength: number,
): string[] {
  if (value === undefined) {
    return [];
  }
  if (!Array.isArray(value) || value.length > maximumItems) {
    throw new PolicyViolation(
      "invalid_request",
      `${label} must be an array with at most ${maximumItems} items`,
    );
  }
  return [
    ...new Set(
      value.map((item, index) =>
        stringInput(item, `${label}[${index}]`, {
          maxLength: maximumLength,
        }).trim(),
      ),
    ),
  ];
}

function enumInput<T extends readonly string[]>(
  value: unknown,
  label: string,
  options: T,
): T[number] {
  const result = stringInput(value, label, { maxLength: 64 }).trim();
  if (!options.includes(result)) {
    throw new PolicyViolation(
      "invalid_request",
      `${label} must be one of: ${options.join(", ")}`,
    );
  }
  return result as T[number];
}

function optionalSha256(value: unknown): string | undefined {
  const result = optionalString(value)?.toLowerCase();
  if (result && !/^[a-f0-9]{64}$/.test(result)) {
    throw new PolicyViolation(
      "invalid_request",
      "sha256 must contain exactly 64 hexadecimal characters",
    );
  }
  return result;
}

function optionalCanonicalUrl(value: unknown): string | undefined {
  const result = optionalString(value);
  if (!result) {
    return undefined;
  }
  if (result.length > 2_048) {
    throw new PolicyViolation(
      "invalid_request",
      "canonicalUrl must not exceed 2048 characters",
    );
  }
  let parsed: URL;
  try {
    parsed = new URL(result);
  } catch {
    throw new PolicyViolation(
      "invalid_request",
      "canonicalUrl must be a valid HTTP or HTTPS URL",
    );
  }
  if (
    !["http:", "https:"].includes(parsed.protocol) ||
    parsed.username ||
    parsed.password
  ) {
    throw new PolicyViolation(
      "invalid_request",
      "canonicalUrl must be an HTTP(S) URL without embedded credentials",
    );
  }
  parsed.hash = "";
  return parsed.toString();
}

function optionalIsoDate(value: unknown): string | undefined {
  const result = optionalString(value);
  if (!result) {
    return undefined;
  }
  if (
    result.length > 64 ||
    !/^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2}))?$/.test(
      result,
    ) ||
    Number.isNaN(Date.parse(result))
  ) {
    throw new PolicyViolation(
      "invalid_request",
      "reviewedAt must be an ISO date or timestamp",
    );
  }
  return result;
}

function sourceIdInput(value: unknown, documentId: string): string {
  const result = optionalString(value) ?? `siyuan:${documentId}`;
  if (
    result.length > 128 ||
    !/^[A-Za-z0-9][A-Za-z0-9._:/-]*$/.test(result)
  ) {
    throw new PolicyViolation(
      "invalid_request",
      "sourceId must be 1-128 URL-safe identifier characters",
    );
  }
  return result;
}

function documentTitleInput(value: unknown): string {
  try {
    return normalizeDocumentTitle(value);
  } catch (error) {
    throw new PolicyViolation(
      "invalid_request",
      error instanceof Error ? error.message : String(error),
    );
  }
}

function delay(milliseconds: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, milliseconds);
  });
}

function headingLike(blockType: string): boolean {
  return /^h[1-6]$/.test(blockType);
}

function genericToolConfig(
  title: string,
  description: string,
  inputSchema: Record<string, unknown>,
  readOnly: boolean,
): kernel.IAgentCapabilityConfig {
  return {
    title,
    description,
    // SiYuan 3.8.1 Agent approval is driven by declared effects. Read
    // capabilities may inspect local note/plugin state; mutating capabilities
    // conservatively declare both the reads needed for policy/state checks and
    // the eventual local write.
    effects: readOnly
      ? { localRead: true }
      : { localRead: true, localWrite: true },
    inputSchema,
    outputSchema: {
      type: "object",
      additionalProperties: true,
    },
  } as kernel.IAgentCapabilityConfig;
}

function confirmedProperty(): Record<string, unknown> {
  return {
    type: "boolean",
    description:
      "Set true only after the user explicitly approves an operation whose active policy is 'confirm'.",
  };
}

function taggingProperty(): Record<string, unknown> {
  return {
    type: "object",
    description:
      "Optional per-operation tag choice. In ask mode, use decision='add' or decision='skip'. No fixed source tag is required.",
    properties: {
      decision: {
        type: "string",
        enum: ["use_default", "add", "skip", "propose"],
      },
      tags: {
        type: "array",
        items: { type: "string" },
        description:
          "Custom or AI-summarized tag names without leading # characters.",
      },
    },
    additionalProperties: false,
  };
}

class SiYuanMasterKernelPlugin {
  private officialVersion = "unknown";
  private officialTools: StockTool[] = [];
  private readonly uploads = new UploadStore();
  private readonly api: kernel.ISiyuan = siyuan;
  private readonly client = new KernelApiClient(this.api);
  private readonly audit = new AuditStore(this.api, () => this.policy);
  private readonly knowledgeRegistry = new KnowledgeRegistryStore(
    this.api.storage,
  );
  private readonly coverage = new CoverageStore(this.api);
  private policy: PluginPolicy = clonePolicy(DEFAULT_POLICY);
  private readonly policyStorage = new PolicyStorage(
    this.api,
    policy => { this.policy = policy; },
    action => this.audit.serializeFileWrite(action),
  );
  private readonly registeredCapabilities: string[] = [];
  private readonly structurePreviews = new Map<
    string,
    StructurePreview
  >();

  constructor() {
    // SiYuan kernel invokes every IPluginLifecycle field; unbound values
    // (undefined / non-function) surface as "not bound to a function".
    // onrunning is post-onload "running" — no re-init or tool registration.
    this.api.plugin.lifecycle.onload = this.onload.bind(this);
    this.api.plugin.lifecycle.onrunning = this.onrunning.bind(this);
    this.api.plugin.lifecycle.onunload = this.onunload.bind(this);
  }

  private async onload(): Promise<void> {
    await this.reloadPolicy();
    await this.api.rpc.bind(
      "reloadPolicy",
      async () => this.reloadPolicy(),
      "Reload the SiYuanMaster policy from plugin-private storage.",
    );
    await this.api.rpc.bind(
      "savePolicy",
      async (policy: unknown) => this.savePolicy(policy),
      "Save and verify the SiYuanMaster policy through the kernel writer.",
    );
    await this.api.rpc.bind(
      "getStatus",
      async () => this.status(),
      "Return SiYuanMaster kernel status.",
    );

    await this.registerPolicyTool();
    await this.registerNotebookTool();
    await this.registerNotebookManagementTools();
    await this.registerCreateNotebookTool();
    await this.registerDocumentTreeTool();
    await this.registerSearchTool();
    await this.registerReadTool();
    await this.registerResolveDocumentTool();
    await this.registerReadNoteSegmentsTool();
    await this.registerScopeReadTools();
    await this.registerKnowledgeSourceTool();
    await this.registerWikiAuthorityTool();
    await this.registerKnowledgeStatusTool();
    await this.registerFindWikiCandidatesTool();
    await this.registerListWikiTemplatesTool();
    await this.registerRenderWikiTemplateTool();
    await this.registerValidateWikiTemplateTool();
    await this.registerValidatePdfConversionTool();
    await this.registerPlanSourceIngestTool();
    await this.registerCreateTool();
    await this.registerAppendTool();
    await this.registerUpdateTool();
    await this.registerEditBlockTool();
    await this.registerRenameTool();
    await this.registerMoveTool();
    await this.registerDeleteTool();
    await this.registerApplyTagsTool();
    await this.registerTagSuggestionTool();
    await this.registerSummaryTool();
    await this.registerMemoryTool();
    await this.registerAuditTool();
    await this.registerDomains();

    await this.api.logger.info(
      `SiYuanMaster loaded with ${this.registeredCapabilities.length} Agent capabilities (technical id siyuanmaster)`,
    );
  }

  /**
   * Kernel "running" transition after onload. Intentionally empty: Agent
   * capabilities and RPC are registered in onload; re-doing that here would
   * double-register.
   */
  private async onrunning(): Promise<void> {
    // no-op: IPluginLifecycle requires a bound function on SiYuan 3.8+
  }

  private async onunload(): Promise<void> {
    for (const capability of this.registeredCapabilities) {
      await this.api.agent.unregisterCapability(capability);
    }
    await this.api.rpc.unbind("reloadPolicy");
    await this.api.rpc.unbind("savePolicy");
    await this.api.rpc.unbind("getStatus");
    this.structurePreviews.clear();
    this.uploads.clear();
  }

  private async reloadPolicy(): Promise<Record<string, unknown>> {
    return this.status(await this.policyStorage.reload());
  }

  private async savePolicy(policy: unknown): Promise<Record<string, unknown>> {
    return this.status(await this.policyStorage.save(policy));
  }

  private async status(snapshot?: PolicySnapshot): Promise<Record<string, unknown>> {
    const policy = clonePolicy(snapshot?.policy ?? this.policy);
    const metadata = snapshot ?? this.policyStorage.metadata;
    return {
      ...metadata,
      policy,
      product: "siyuanmaster",
      technicalId: "siyuanmaster",
      toolCount: this.registeredCapabilities.length,
      officialVersion: this.officialVersion,
      /** SHA-256 over the canonical JSON of the normalized policy. The
       * settings UI compares this after reload so "confirmed effective"
       * covers the full policy, not just mode + count. */
      policyFingerprint: await computePolicyFingerprint(policy),
      accessMode: policy.access.mode,
      selectedNotebookCount:
        policy.access.selectedNotebookIds.length,
      taggingMode: policy.tagging.mode,
      safety: policy.safety,
      capabilities: {
        resolveDocument: true,
        readNoteSegments: true,
        editBlock: true,
        safeWriteTransaction: true,
        knowledgeRegistry: true,
        authorityLookup: true,
        wikiTemplates: true,
        pdfConversionValidation: true,
        sourceIngestPlan: true,
        permissionInheritance: policy.safety.permissionInheritance,
        referenceProtection: policy.safety.referenceProtection,
      },
    };
  }

  private async registerTool(
    name: string,
    config: kernel.IAgentCapabilityConfig,
    handler: (input: Record<string, unknown>) => Promise<unknown>,
  ): Promise<void> {
    if (name === "search_notes") {
      const external = { localRead: true, dataEgress: true, externalCost: true };
      config.actionEffects = { semantic: external, hybrid: external };
    }
    if(name==="update_note") {
      const external={localRead:true,localWrite:true,dataEgress:true,externalCost:true};
      config.actionEffects={image:external,sync:external,snapshot:external};
    }
    if(name==="read_note") {
      const external={localRead:true,dataEgress:true,externalCost:true};
      config.actionEffects={image:external,pdf:external};
    }
    await this.api.agent.registerCapability(name, config, handler);
    this.registeredCapabilities.push(name);
  }

  private ensureOperation(
    operation: ControlledOperation,
    confirmed: boolean,
  ): void {
    const guard = evaluateOperation(
      this.policy,
      operation,
      confirmed,
    );
    if (guard.allowed) {
      return;
    }
    throw new PolicyViolation(
      guard.requiresConfirmation
        ? "confirmation_required"
        : "operation_denied",
      guard.reason ?? `Operation '${operation}' is unavailable`,
    );
  }

  private ensureOperationCanPreview(
    operation: ControlledOperation,
  ): void {
    if (this.policy.operations[operation] === "deny") {
      throw new PolicyViolation(
        "operation_denied",
        `Operation '${operation}' is denied by the active policy`,
      );
    }
  }

  private async listAllNotebooks(): Promise<NotebookSummary[]> {
    return this.client.listNotebooks();
  }

  private async assertNotebookAllowed(
    notebookIdValue: unknown,
  ): Promise<NotebookSummary> {
    const notebookId = assertSiyuanId(
      notebookIdValue,
      "notebookId",
    );
    const notebook = (await this.listAllNotebooks()).find(
      (item) => item.id === notebookId,
    );
    if (!notebook) {
      throw new PolicyViolation(
        "invalid_request",
        "Notebook was not found",
      );
    }
    if (!isNotebookAllowed(notebookId, this.policy)) {
      throw new PolicyViolation(
        "notebook_denied",
        "The requested notebook is outside the active SiYuanMaster policy",
      );
    }
    return notebook;
  }

  private async assertDocumentAllowed(
    documentIdValue: unknown,
  ): Promise<DocumentContext> {
    const documentId = assertSiyuanId(
      documentIdValue,
      "documentId",
    );
    const context = await this.client.getDocumentContext(documentId);
    // P0/P1 invariant: notebook permission applies to all descendant
    // documents and blocks. No document-level overrides.
    if (!isNotebookAllowed(context.document.box, this.policy)) {
      throw new PolicyViolation(
        "notebook_denied",
        "The requested document is outside the active SiYuanMaster access boundary",
      );
    }
    return context;
  }

  private async assertExactDocumentAllowed(
    documentIdValue: unknown,
    label = "documentId",
  ): Promise<DocumentContext> {
    const documentId = assertSiyuanId(documentIdValue, label);
    const context = await this.assertDocumentAllowed(documentId);
    if (
      context.requested.type !== "d" ||
      context.requested.id !== documentId
    ) {
      throw new PolicyViolation(
        "invalid_request",
        `${label} must identify a document, not a child block`,
      );
    }
    return context;
  }

  private createPreviewToken(): string {
    const values = new Uint32Array(4);
    if (globalThis.crypto?.getRandomValues) {
      globalThis.crypto.getRandomValues(values);
    } else {
      for (let index = 0; index < values.length; index += 1) {
        values[index] = Math.floor(Math.random() * 0xffffffff);
      }
    }
    return [...values]
      .map((value) => value.toString(36).padStart(7, "0"))
      .join("");
  }

  private saveStructurePreview<T extends StructurePreview>(
    preview: Omit<T, "token" | "expiresAt">,
  ): T {
    const now = Date.now();
    for (const [token, item] of this.structurePreviews.entries()) {
      if (item.expiresAt <= now) {
        this.structurePreviews.delete(token);
      }
    }
    const token = this.createPreviewToken();
    const stored = {
      ...preview,
      token,
      expiresAt: now + STRUCTURE_PREVIEW_TTL_MS,
    } as T;
    this.structurePreviews.set(token, stored);
    return stored;
  }

  private getStructurePreview<T extends StructurePreview>(
    tokenValue: unknown,
    kind: T["kind"],
  ): T {
    const token = stringInput(tokenValue, "previewToken", {
      maxLength: 128,
    }).trim();
    const preview = this.structurePreviews.get(token);
    if (!preview || preview.expiresAt <= Date.now()) {
      this.structurePreviews.delete(token);
      throw new PolicyViolation(
        "preview_expired",
        "The structural preview is missing or expired; request a new preview",
      );
    }
    if (preview.kind !== kind) {
      throw new PolicyViolation(
        "invalid_request",
        `previewToken is not valid for '${kind}'`,
      );
    }
    return preview as T;
  }

  private consumeStructurePreview<T extends StructurePreview>(
    tokenValue: unknown,
    kind: T["kind"],
  ): T {
    const preview = this.getStructurePreview<T>(tokenValue, kind);
    this.structurePreviews.delete(preview.token);
    return preview;
  }

  private async accessibleNotebookIds(): Promise<string[]> {
    return (await this.listAllNotebooks())
      .filter((notebook) =>
        isNotebookAllowed(notebook.id, this.policy),
      )
      .map((notebook) => notebook.id);
  }

  private async runTool<T>(
    operation: string,
    isReadOperation: boolean,
    metadata: ToolRunMetadata,
    task: () => Promise<T>,
  ): Promise<Record<string, unknown>> {
    try {
      const result = await task();
      const resultRecord =
        result && typeof result === "object"
          ? (result as Record<string, unknown>)
          : undefined;
      const tagCount =
        resultRecord &&
        "addedTags" in resultRecord &&
        Array.isArray(resultRecord.addedTags)
          ? (resultRecord.addedTags as unknown[]).length
          : undefined;
      // Keep the successful mutation distinct from a failed tag update.
      const partialTagFailure =
        resultRecord?.tagStatus === "failed"
          ? {
              message: operation === "rename" || operation === "move"
                ? "structure verified; tag update failed (partial success — inspect tags before apply_tags)"
                : "body write completed; tag update failed (partial success — retry tags via apply_tags)",
            }
          : undefined;
      await this.audit.record(
        {
          operation,
          outcome: "allowed",
          ...metadata,
          tagCount,
          ...partialTagFailure,
        },
        isReadOperation,
      );
      return { ok: true, result };
    } catch (error) {
      const violation =
        error instanceof PolicyViolation ? error : undefined;
      const outcome: AuditEntry["outcome"] =
        violation?.code === "confirmation_required" ||
        violation?.code === "tag_decision_required"
          ? "confirmation_required"
          : violation?.code === "operation_denied" ||
              violation?.code === "notebook_denied"
            ? "denied"
            : "failed";
      const detail = error instanceof Error ? error.message : String(error);
      const message = violation?.code === "state_changed"
        ? `write not executed: ${detail}`
        : detail;
      await this.audit.record(
        {
          operation,
          outcome,
          ...metadata,
          message,
        },
        isReadOperation,
      );
      return {
        ok: false,
        error: {
          code: violation?.code ?? "operation_failed",
          message,
        },
      };
    }
  }

  private async tagState(documentId: string): Promise<{
    attrs: Record<string, string>;
    tags: string[];
    alreadyTagged: boolean;
  }> {
    const attrs = await this.client.getBlockAttrs(documentId);
    return {
      attrs,
      tags: splitStoredTags(attrs.tags),
      alreadyTagged: isAlreadyTaggedOnce(attrs),
    };
  }

  private async ensureTagDecisionReady(
    operation: TaggableOperation,
    taggingInput: unknown,
    documentId?: string,
  ): Promise<void> {
    const state = documentId
      ? await this.tagState(documentId)
      : { tags: [], alreadyTagged: false };
    const plan = planTags(
      this.policy,
      operation,
      taggingInput,
      state.tags,
      state.alreadyTagged,
    );
    if (plan.action === "confirm") {
      throw new PolicyViolation("tag_decision_required", plan.reason);
    }
  }

  private async applyTags(
    documentId: string,
    operation: TaggableOperation,
    taggingInput: unknown,
  ): Promise<{ addedTags: string[]; reason: string }> {
    const state = await this.tagState(documentId);
    const plan = planTags(
      this.policy,
      operation,
      taggingInput,
      state.tags,
      state.alreadyTagged,
    );
    if (plan.action === "confirm") {
      throw new PolicyViolation("tag_decision_required", plan.reason);
    }
    if (plan.action !== "apply") {
      return { addedTags: [], reason: plan.reason };
    }
    await this.appendTagAttrs(documentId, state.attrs, plan.tags);
    return { addedTags: plan.tags, reason: plan.reason };
  }

  private async appendTagAttrs(
    documentId: string,
    previous: Record<string, string>,
    additions: string[],
  ): Promise<void> {
    // planTags already removed existing values. Preserve the original attribute
    // verbatim, including imported tags longer than the suggestion limit.
    const attrs: Record<string, string> = {
      tags: [previous.tags, ...additions].filter(Boolean).join(","),
    };
    if (this.policy.tagging.mode === "once") {
      attrs[TAGGED_ONCE_ATTR] = "true";
    }
    await this.client.setBlockAttrs(documentId, attrs);
  }

  /**
   * A non-transactional write API may commit before its response fails.
   * Structural tools verify successful responses separately; API errors
   * still require readback before retrying, just like body writes.
   */
  private async runBodyWrite<T>(
    action: () => Promise<T>,
    what: string,
  ): Promise<T> {
    try {
      return await action();
    } catch (error) {
      throw new PolicyViolation(
        "outcome_unknown",
        `${what} result uncertain - the kernel may have committed it; do not auto-retry; read back the target before any retry: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
  }

  /**
   * Post-body-write tag application. The body write has already succeeded
   * when this runs, so a tag failure must NOT surface as a plain tool
   * failure — the caller would reasonably retry the body write and
   * duplicate it. Instead report partial success: body written, tags
   * failed, retry tags only via apply_tags. `bodyVerified` distinguishes
   * tools whose body went through SafeWriteTxn readback verification
   * (update_note) from create/append/save_memory, whose body write is only
   * known to have returned success from the kernel API.
   */
  private async applyTagsAfterBodyWrite(
    documentId: string,
    operation: TaggableOperation,
    taggingInput: unknown,
    bodyVerified: boolean,
  ): Promise<{
    addedTags: string[];
    reason: string;
    tagStatus: "applied" | "skipped" | "failed";
    tagError?: string;
  }> {
    try {
      const result = await this.applyTags(documentId, operation, taggingInput);
      return {
        ...result,
        tagStatus: result.addedTags.length > 0 ? "applied" : "skipped",
      };
    } catch (error) {
      return {
        addedTags: [],
        reason: bodyVerified
          ? "body write committed and verified by readback; tag update failed — retry tags separately with apply_tags, do not repeat the body write"
          : "body write completed (kernel API returned success; no independent readback); tag update failed — retry tags separately with apply_tags, do not repeat the body write",
        tagStatus: "failed",
        tagError:
          error instanceof Error ? error.message : String(error),
      };
    }
  }

  private async registerDomains() {
    const info = await this.client.post<{siyuanVer:string}>("/api/system/getWorkspaceInfo",{}).catch(()=>null);
    this.officialVersion=info?.siyuanVer??"unknown";
    this.officialTools=stockTools(this.officialVersion);
    await this.registerTool("operation_guide",genericToolConfig(
      "思源大师 · 操作指南",
      "Discover official domain tools, local host version, per-action inputs, defaults, outputs, errors, scope and required approvals. Omit domain to list domains.",
      {type:"object",properties:{domain:{type:"string",enum:this.officialTools.map(t=>t.name)},action:{type:"string"}},additionalProperties:false},true,
    ),async input=>this.runTool("operation_guide",true,{},async()=>{
      const exposed=await exposedStockTools(this.api).catch(()=>undefined);
      const meta={kernel:this.officialVersion,testedVersion:versions.includes(this.officialVersion),discovery:exposed?"live":"offline"};
      const routes=Object.fromEntries(Object.entries(workflows).filter(([name])=>name!=="subitems"||this.officialVersion==="3.9.0"));
      if(input.domain===undefined) return {...meta,workflows:routes,domains:this.officialTools.map(t=>({
        domain:t.name,tool:"official_"+t.name,title:domains[t.name]!.title,actions:actions(t),nativeExposed:exposed?.has(t.name),
      }))};
      const tool=this.officialTools.find(t=>t.name===input.domain);
      if(!tool)throw new PolicyViolation("invalid_request","Unknown domain");
      const selection=actions(tool).filter(a=>input.action===undefined||a===input.action);
      if(!selection.length)throw new PolicyViolation("capability_unavailable","Operation not available on this kernel version");
      const host=exposed?.get(tool.name);
      return {...meta,tool:"official_"+tool.name,nativeExposed:exposed?.has(tool.name),output:host?.outputSchema??"MCP content[]",operations:selection.map(a=>{
        const spec=describe(tool,a);
        for(const [key,field] of Object.entries(spec.fields)){
          const hint=host?.inputSchema.properties[key]?.description;
          if(hint)field.description=hint;
        }
        return {...spec,decision:this.policy.operations[spec.permission],
          scopeSatisfied:!spec.wholeWorkspace||(this.policy.access.mode==="denylist"&&!this.policy.access.selectedNotebookIds.length),
          granted:!spec.grant||!!this.policy.officialActions?.includes(tool.name+"."+a)};
      })};
    }));
    for(const tool of this.officialTools) {
      await this.registerTool("official_"+tool.name,domainSchema(tool),async input=>{
        const action=actionName(tool,input);
        const spec=action?describe(tool,action):undefined;
        const operation=`official.${tool.name}.${action??"invalid"}`;
        const confirmed=input.confirmed===true;
        const policy=this.policy;
        return this.runTool(operation,!spec?.preview,{confirmed,preview:!!spec?.preview&&input.previewToken===undefined},async()=>{
          if(!action)throw new PolicyViolation("invalid_request","Select an action from operation_guide");
          let consumed=false;
          try {
            return await runOfficial({
              api:this.api,client:this.client,policy,version:this.officialVersion,
              check:(op,preview)=>{
                if(this.policy!==policy)throw new PolicyViolation("state_changed","Policy changed during the request");
                if(preview)this.ensureOperationCanPreview(op);
                else this.ensureOperation(op,confirmed);
              },
              save:fingerprint=>this.saveStructurePreview<ExtensionPreview>({kind:"official",fingerprint}),
              consume:token=>{
                const preview=this.consumeStructurePreview<ExtensionPreview>(token,"official");
                consumed=true;
                return preview.fingerprint;
              },
            },tool,action,input);
          }catch(e){
            if(e instanceof ReadActionError && e.code==="state_changed")throw new PolicyViolation(e.code,e.message);
            if(e instanceof ExtensionFailure&&e.code==="verification_failed")throw new PolicyViolation(e.code,e.message);
            if(consumed)throw new PolicyViolation("outcome_unknown","Native operation not verified. Inspect the target before any retry.");
            if(e instanceof PolicyViolation)throw e;
            if(e instanceof ExtensionFailure||e instanceof ReadActionError)throw new PolicyViolation(e.code,e.message);
            throw new PolicyViolation("capability_unavailable","Check the selected target, host version and exposure settings");
          }
        });
      });
    }
  }

  private async registerPolicyTool(): Promise<void> {
    await this.registerTool(
      "get_policy",
      genericToolConfig(
        "Get SiYuanMaster Access Boundary Policy",
        "Call this before any SiYuan operation. Returns the notebook boundary, operation decisions, safety policy (snapshot, reference protection, long-document limits, block edit), optional tagging policy, and the accepted native MCP security boundary. SiYuan 3.8.1 exposes these Agent capabilities with the plugin__siyuanmaster__ prefix and a stable hash suffix.",
        {
          type: "object",
          properties: {},
          additionalProperties: false,
        },
        true,
      ),
      async () => ({
        product: {
          brand: "siyuanmaster",
          displayName: { default: "SiYuanMaster", "zh-CN": "思源大师" },
          technicalId: "siyuanmaster",
          version: PRODUCT_VERSION,
          namespace: "plugin__siyuanmaster__",
          registrationApi: "siyuan.agent.registerCapability",
          runtimeNamePattern:
            "plugin__siyuanmaster__<local_name>__<stable_12_hex_hash>",
        },
        access: this.policy.access,
        operations: this.policy.operations,
        tagging: this.policy.tagging,
        safety: this.policy.safety,
        capabilities: {
          resolveDocument: "read-only path lookup; writes require exact IDs",
          structureTagging: "move_note and rename_note use batchOrganize on the exact document only. Preview and execute with identical tagging. Verify tagStatus separately.",
          readNoteSegments: "outline + full-block windows with hard limits",
          editBlock:
            "exact block ID + expected content/hash + reference impact + Safe Write Transaction",
          safeWriteTransaction:
            "snapshot → confirm → recheck → execute once → readback; no auto-retry on unknown",
          scopeRead:
            "paginated full listing (afterPath + member fingerprint) and full-body paging (offset + export hash) with a coverage ledger that only reports complete on exact tiling",
          knowledgeRegistry:
            "optional metadata-only Source Manifest + Authority Registry with access-filtered status and deterministic candidates",
          authorityLookup:
            "optional registered source/title/alias/type lookup for workflows that opt into the registry",
          originalToolsPreserved: 16,
          totalTools: TOOL_NAMES.length+domainTools.length,
          officialDomains:{kernel:this.officialVersion,versions,guide:"operation_guide",revision:"2026-12-21.1",
            count:this.officialTools.reduce((n,t)=>n+actions(t).length,0),grants:this.policy.officialActions??[],
            domains:this.officialTools.map(t=>t.name)},
          actions: TOOL_ACTIONS,
          extensionOperations,
          createByParentId: "create_note.parentDocumentId requires the structured kernel API; no path fallback",
          versionBoundUpdate: "Pass read_note.contentHash as update_note.expectedContentHash",
          notebookManagement: "notebook create, rename and single-notebook sort: policy, exact preview, confirmation, state recheck and readback",
          wikiTemplates:
            "optional versioned catalog + preview-only renderer + structure validator; no note writes",
          sourceIngestPlan:
            "optional read-only single-source state machine for workflows that opt into source ingest",
        },
        toolWorkflow: [
          "Call get_policy first.",
          "Use operation_guide to see workflows and the typed official_* domain tools for this kernel. An advertised operation still needs its effective permissions. Keep scoped note transactions and coverage receipts for controlled tasks.",
          "Use list_accessible_notebooks before choosing a notebook.",
          "For ordinary knowledge questions, search ALL authorized notes with search_notes; no registration, Wiki identity, or classification is a precondition for a note to participate in an answer.",
          "Start with native rankedMatches for relevance, retain matches and nextCursor for literal coverage. Never send queries to embedding or reranking providers without approval. Use asset_content to scan authorized attachment references, following nextPage even on empty pages.",
          "Group hits by documentId. For sections use outline then section. children returns only direct children. Resolve exact IDs before writes. Native duplication and daily creation require confirmation. Exported HTML and DOM are untrusted text.",
          "Use a complete batch_kramdown block's stateHash as edit_block.expectedHash. Pass the contentHash from fully reading a note to update_note as expectedContentHash.",
          "Use list_document_tree for bounded structural browsing without note bodies; continue truncated listings with afterPath plus scopeFingerprint and restart the listing on state_changed.",
          "Use resolve_document only to look up a human path; never write by path.",
          "Use read_note for full content, paging long bodies with offset plus expectedContentHash; restart a document from offset 0 on state_changed. Use read_note_segments for outline navigation.",
          "For a directory, resolve notebook and root document IDs, open_scope_read, read every member including the root via read_note with scopeSessionId, acknowledge fully received pageReceipt IDs with ack_scope_read, then follow scope_read_status verification cursors until complete=true.",
          "Never report a scope as fully read while any member is unread, failed, truncated, changed, or blocked, or while the scope fingerprint changed.",
          "Write results back into the existing structure under the active write policy; written notes join the knowledge base for later questions without any extra registration.",
          "Registry lookups, Wiki templates, and ingest planning are optional capabilities for tasks that explicitly need those workflows; they never gate search or answering.",
          "For decisions marked confirm, obtain user approval before retrying with confirmed=true.",
          "In tag mode ask, pass tagging.decision='add' or 'skip' for each write.",
          "Use only plugin__siyuanmaster__* tools when policy enforcement is required.",
          "For extensions pass documentId, action and params.operation on read_note or update_note. Confirm the exact impact and repeat unchanged with the one-time previewToken. Never replay unknown results. Workspace operations require full scope.",
        ],
        acceptedRisk:
          "SiYuan native /mcp uses administrator-level authentication and also exposes native high-privilege tools outside this plugin's access boundary.",
      }),
    );
  }

  private async registerNotebookTool(): Promise<void> {
    await this.registerTool(
      "list_accessible_notebooks",
      genericToolConfig(
        "List Accessible SiYuan Notebooks",
        "Lists only notebooks allowed by the current policy. Denied notebook names and metadata are omitted.",
        {
          type: "object",
          properties: {
            includeClosed: {
              type: "boolean",
              description:
                "Include closed notebooks when they are allowed.",
            },
          },
          additionalProperties: false,
        },
        true,
      ),
      async (input) =>
        this.runTool(
          "list_accessible_notebooks",
          true,
          {},
          async () => {
            const includeClosed = input.includeClosed === true;
            const notebooks = (await this.listAllNotebooks()).filter(
              (notebook) =>
                isNotebookAllowed(notebook.id, this.policy) &&
                (includeClosed || !notebook.closed),
            );
            return {
              accessMode: this.policy.access.mode,
              count: notebooks.length,
              notebooks: notebooks.map((notebook) => ({
                id: notebook.id,
                name: notebook.name,
                sort: notebook.sort,
                closed: Boolean(notebook.closed),
                encrypted: Boolean(notebook.encrypted),
              })),
            };
          },
        ),
    );
  }

  private async registerCreateNotebookTool(): Promise<void> {
    await this.registerTool(
      "create_notebook",
      genericToolConfig(
        "Safely Create a Notebook",
        "In denylist mode only, preview a new notebook, obtain explicit confirmation, recheck policy and name, create once and verify the returned ID. Allowlist mode cannot pre-authorize a new ID and is denied.",
        {
          type: "object",
          properties: {
            name: { type: "string", description: "New plain notebook name." },
            previewToken: { type: "string", description: "Omit to preview; supply the one-time token to execute." },
            confirmed: confirmedProperty(),
          },
          required: ["name"],
          additionalProperties: false,
        },
        false,
      ),
      async input => {
        const executing = Boolean(optionalString(input.previewToken));
        const confirmed = input.confirmed === true;
        return this.runTool(executing ? "notebook_create" : "notebook_create_preview", !executing,
          { confirmed, preview: !executing }, async () => {
            this.ensureOperationCanPreview("create");
            const name = stringInput(input.name, "name", { maxLength: 256 });
            if (name !== name.trim() || !name || /[\x00-\x1f\x7f<>]/.test(name)) {
              throw new PolicyViolation("invalid_request", "Notebook name must be a nonempty plain label without control characters or markup.");
            }
            if (this.policy.access.mode !== "denylist") {
              throw new PolicyViolation("operation_denied", "Notebook creation is unavailable in allowlist mode; a new notebook ID cannot be pre-authorized.");
            }
            const policyFingerprint = await computePolicyFingerprint(clonePolicy(this.policy));
            if (!executing) {
              if ((await this.listAllNotebooks()).some(n => n.name === name)) {
                throw new PolicyViolation("name_conflict", "The requested notebook name is unavailable.");
              }
              const preview = this.saveStructurePreview<NotebookCreatePreview>({
                kind: "notebook_create", newName: name, policyFingerprint,
              });
              return { mode: "preview", previewToken: preview.token,
                expiresAt: new Date(preview.expiresAt).toISOString(), proposed: { name },
                policyDecision: this.policy.operations.create, requiresUserConfirmation: true,
                impact: "Creates one notebook; the current denylist policy applies to it.",
                collisionCheck: "no matching notebook name at preview time" };
            }
            const pending = this.getStructurePreview<NotebookCreatePreview>(input.previewToken, "notebook_create");
            this.ensureOperation("create", confirmed);
            if (!confirmed) throw new PolicyViolation("confirmation_required", "Explicit approval of this exact notebook preview is required.");
            if (pending.newName !== name) throw new PolicyViolation("invalid_request", "The request does not match the notebook preview.");
            this.consumeStructurePreview<NotebookCreatePreview>(input.previewToken, "notebook_create");
            if (pending.policyFingerprint !== policyFingerprint) throw new PolicyViolation("state_changed", "The policy changed; request a new preview.");
            if ((await this.listAllNotebooks()).some(n => n.name === name)) {
              throw new PolicyViolation("name_conflict", "The requested notebook name is unavailable.");
            }
            if (this.policy.access.mode !== "denylist" ||
                await computePolicyFingerprint(clonePolicy(this.policy)) !== pending.policyFingerprint) {
              throw new PolicyViolation("state_changed", "The policy changed; request a new preview.");
            }
            this.ensureOperation("create", confirmed);
            const created = await this.runBodyWrite(() => this.client.createNotebook(name), "create_notebook");
            let after: NotebookSummary;
            try { after = await this.assertNotebookAllowed(created.id); }
            catch { throw new PolicyViolation("outcome_unknown", "Notebook creation was accepted but readback or access failed; do not auto-retry."); }
            if (after.name !== name) throw new PolicyViolation("verification_failed", "Notebook creation was accepted but its name was not verified; do not auto-retry.");
            return { mode: "executed", notebookId: after.id, name: after.name, verified: true };
          });
      },
    );
  }

  private async registerNotebookManagementTools(): Promise<void> {
    for (const kind of ["notebook_rename", "notebook_sort"] as const) {
      const rename = kind === "notebook_rename";
      const operation: ControlledOperation = rename ? "rename" : "move";
      await this.registerTool(
        rename ? "rename_notebook" : "set_notebook_sort",
        genericToolConfig(
          rename ? "Safely Rename an Allowed Notebook" : "Safely Set an Allowed Notebook Sort",
          "Two-step exact preview and explicit confirmation; checks notebook access and current policy again before one write, then reads back. Never auto-retry an uncertain result.",
          {
            type: "object",
            properties: {
              notebookId: { type: "string", description: "Exact allowed notebook ID." },
              ...(rename
                ? { newName: { type: "string", description: "New plain notebook name." } }
                : { newSort: { type: "integer", description: "New signed 32-bit sort value for this notebook only." } }),
              previewToken: { type: "string", description: "Omit to preview; provide the exact one-time token to execute." },
              confirmed: confirmedProperty(),
            },
            required: ["notebookId", rename ? "newName" : "newSort"],
            additionalProperties: false,
          },
          false,
        ),
        async (input) => {
          const executing = Boolean(optionalString(input.previewToken));
          const confirmed = input.confirmed === true;
          const notebookId = optionalString(input.notebookId);
          return this.runTool(
            executing ? kind : `${kind}_preview`,
            !executing,
            { notebookId, confirmed, preview: !executing },
            async () => {
              this.ensureOperationCanPreview(operation);
              const id = assertSiyuanId(input.notebookId, "notebookId");
              if (!isNotebookAllowed(id, this.policy)) {
                throw new PolicyViolation("notebook_denied", "The requested notebook is outside the active SiYuanMaster policy.");
              }
              let newName: string | undefined;
              let newSort: number | undefined;
              if (rename) {
                newName = stringInput(input.newName, "newName", { maxLength: 256 });
                if (newName !== newName.trim() || !newName || /[\x00-\x1f\x7f<>]/.test(newName)) {
                  throw new PolicyViolation("invalid_request", "Notebook name must be a nonempty plain label without control characters or markup.");
                }
              } else {
                if (typeof input.newSort !== "number" || !Number.isInteger(input.newSort) ||
                    input.newSort < -2147483648 || input.newSort > 2147483647) {
                  throw new PolicyViolation("invalid_request", "newSort must be a signed 32-bit integer.");
                }
                newSort = input.newSort;
              }
              // Access must be checked before returning notebook metadata.
              const notebook = await this.assertNotebookAllowed(id);
              if (!executing) {
                if ((rename && notebook.name === newName) || (!rename && notebook.sort === newSort)) {
                  throw new PolicyViolation("invalid_request", "The requested notebook state is unchanged.");
                }
                if (rename && (await this.listAllNotebooks()).some(n => n.id !== id && n.name === newName)) {
                  throw new PolicyViolation("name_conflict", "The requested notebook name is unavailable.");
                }
                const preview = this.saveStructurePreview<NotebookManagementPreview>({
                  kind, notebookId: id, name: notebook.name, sort: notebook.sort,
                  closed: Boolean(notebook.closed), encrypted: Boolean(notebook.encrypted),
                  newName, newSort,
                });
                return {
                  mode: "preview", previewToken: preview.token,
                  expiresAt: new Date(preview.expiresAt).toISOString(),
                  source: { notebookId: id, name: notebook.name, sort: notebook.sort, closed: Boolean(notebook.closed) },
                  proposed: rename ? { name: newName } : { sort: newSort },
                  policyDecision: this.policy.operations[operation],
                  requiresUserConfirmation: true,
                  impact: rename
                    ? "Notebook identity and its documents remain; the notebook root document title may also change."
                    : "Only this notebook's sort value is written; other notebooks retain their sort values.",
                  collisionCheck: rename ? "no matching notebook name at preview time" : "not applicable",
                };
              }
              const pending = this.getStructurePreview<NotebookManagementPreview>(input.previewToken, kind);
              this.ensureOperation(operation, confirmed);
              if (!confirmed) throw new PolicyViolation("confirmation_required", "Explicit approval of this exact notebook preview is required.");
              if (pending.notebookId !== id || pending.newName !== newName || pending.newSort !== newSort) {
                throw new PolicyViolation("invalid_request", "The request does not match the notebook preview.");
              }
              this.consumeStructurePreview<NotebookManagementPreview>(input.previewToken, kind);
              if (notebook.name !== pending.name || notebook.sort !== pending.sort ||
                  Boolean(notebook.closed) !== pending.closed || Boolean(notebook.encrypted) !== pending.encrypted) {
                throw new PolicyViolation("state_changed", "Notebook state changed; request a new preview.");
              }
              if (rename && (await this.listAllNotebooks()).some(n => n.id !== id && n.name === newName)) {
                throw new PolicyViolation("name_conflict", "The requested notebook name is unavailable.");
              }
              this.ensureOperation(operation, confirmed);
              const current = await this.assertNotebookAllowed(id);
              if (current.name !== pending.name || current.sort !== pending.sort ||
                  Boolean(current.closed) !== pending.closed || Boolean(current.encrypted) !== pending.encrypted) {
                throw new PolicyViolation("state_changed", "Notebook state changed; request a new preview.");
              }
              this.ensureOperation(operation, confirmed);
              await this.runBodyWrite(
                () => rename ? this.client.renameNotebook(id, newName!) : this.client.setNotebookSort(id, newSort!),
                `${kind} (notebookId=${id})`,
              );
              let after: NotebookSummary;
              try {
                after = await this.assertNotebookAllowed(id);
              } catch {
                throw new PolicyViolation("outcome_unknown", "Notebook write accepted but readback failed; do not auto-retry.");
              }
              if ((rename && after.name !== newName) || (!rename && after.sort !== newSort)) {
                throw new PolicyViolation("verification_failed", "Notebook write accepted but the expected state was not verified; do not auto-retry.");
              }
              return { mode: "executed", notebookId: id, previousName: pending.name,
                name: after.name, previousSort: pending.sort, sort: after.sort, verified: true };
            },
          );
        },
      );
    }
  }

  private async registerDocumentTreeTool(): Promise<void> {
    await this.registerTool(
      "list_document_tree",
      genericToolConfig(
        "List Allowed Document Tree",
        "Returns a bounded document hierarchy from one allowed notebook or document. Only IDs, titles, paths, depth, update time, and child presence are returned; note bodies are never included.",
        {
          type: "object",
          properties: {
            notebookId: {
              type: "string",
              description: "Allowed notebook ID whose tree should be listed.",
            },
            parentDocumentId: {
              type: "string",
              description:
                "Optional exact document ID to use as the returned tree root.",
            },
            maxDepth: {
              type: "number",
              minimum: 1,
              maximum: 10,
              description:
                "Maximum relative depth, 1-10. Default 3. With a parentDocumentId, the selected root is depth 0.",
            },
            maxNodes: {
              type: "number",
              minimum: 1,
              maximum: 500,
              description: "Maximum returned documents, 1-500. Default 200.",
            },
            afterPath: {
              type: "string",
              description:
                "Continuation cursor: physical path of the last row from the previous page's nextAfterPath. Requires scopeFingerprint.",
            },
            scopeFingerprint: {
              type: "string",
              description:
                "Scope fingerprint returned by the first page. Every continuation page verifies it; a mid-enumeration change (move, add, delete, swap) fails with state_changed and the listing must restart.",
            },
            confirmed: confirmedProperty(),
          },
          required: ["notebookId"],
          additionalProperties: false,
        },
        true,
      ),
      async (input) => {
        const confirmed = input.confirmed === true;
        const notebookId =
          typeof input.notebookId === "string"
            ? input.notebookId
            : undefined;
        const parentDocumentId = optionalString(input.parentDocumentId);
        const afterPath = optionalString(input.afterPath);
        const expectedFingerprint = optionalSha256(input.scopeFingerprint);
        if (afterPath && !expectedFingerprint) {
          throw new PolicyViolation(
            "invalid_request",
            "afterPath continuation requires the scopeFingerprint from the first page",
          );
        }
        return this.runTool(
          "list_document_tree",
          true,
          {
            notebookId,
            documentId: parentDocumentId,
            confirmed,
          },
          async () => {
            this.ensureOperation("read", confirmed);
            const notebook = await this.assertNotebookAllowed(
              input.notebookId,
            );
            const parentContext = parentDocumentId
              ? await this.assertExactDocumentAllowed(
                  parentDocumentId,
                  "parentDocumentId",
                )
              : undefined;
            if (
              parentContext &&
              parentContext.document.box !== notebook.id
            ) {
              throw new PolicyViolation(
                "invalid_request",
                "parentDocumentId does not belong to notebookId",
              );
            }
            const maxDepth = boundedInteger(input.maxDepth, 3, 1, 10);
            const maxNodes = boundedInteger(input.maxNodes, 200, 1, 500);
            // Pagination contract: the fingerprint hashes the full eligible
            // member list (id, path, updated) and is returned on every call.
            // Continuation pages verify it against a fresh recomputation; a
            // count-preserving swap or a move with an unchanged max(updated)
            // still changes it, so afterPath keyset paging can never silently
            // skip or duplicate documents.
            const members = await this.client.listScopeMembers({
              notebookId: notebook.id,
              parentDocument: parentContext?.document,
              maxDepth,
            });
            const scopeFingerprint = await computeScopeFingerprint(
              { notebookId: notebook.id, rootDocumentId: parentContext?.document.id ?? null },
              members,
            );
            if (
              expectedFingerprint &&
              expectedFingerprint !== scopeFingerprint
            ) {
              throw new PolicyViolation(
                "state_changed",
                "document tree changed during enumeration; restart the listing from the first page",
              );
            }
            const listing = await this.client.listDocumentTree({
              notebookId: notebook.id,
              parentDocument: parentContext?.document,
              maxDepth,
              maxNodes,
              afterPath: afterPath ?? undefined,
            });
            const returnedCount = listing.rows.length;
            const rowsEnd = returnedCount > 0
              ? listing.rows[returnedCount - 1].path
              : null;
            return {
              notebook: { id: notebook.id, name: notebook.name },
              rootDocumentId: parentContext?.document.id ?? null,
              maxDepth,
              maxNodes,
              totalCount: listing.totalCount,
              eligibleCount: listing.eligibleCount,
              returnedCount,
              truncated: returnedCount < listing.totalCount,
              truncatedByDepth:
                listing.eligibleCount < listing.totalCount,
              truncatedByNodeLimit:
                returnedCount < listing.eligibleCount,
              scopeFingerprint,
              nextAfterPath:
                returnedCount === maxNodes ? rowsEnd : null,
              tree: buildDocumentTree(
                listing.rows,
                parentContext?.document.id,
              ),
            };
          },
        );
      },
    );
  }

  private async indexedNotebookIds(): Promise<string[]> {
    return (await this.listAllNotebooks())
      .filter(n => !n.closed && !n.encrypted && isNotebookAllowed(n.id, this.policy))
      .map(n => exactId(n.id)).sort();
  }

  /** Fixed actions only. The action name put into audit must come from the
   * catalog, never from unvalidated request data. */
  private async combinedRead(
    tool: "search_notes" | "read_note_segments", input: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    const confirmed = input.confirmed === true;
    const search = tool === "search_notes" ? TOOL_ACTIONS.search_notes.find(a => a === input.action) : undefined;
    const read = tool === "read_note_segments" ? TOOL_ACTIONS.read_note_segments.find(a => a === input.action) : undefined;
    const action = search ?? read;
    return this.runTool(`${tool}.${action ?? "invalid"}`, true, { confirmed }, async () => {
      if (!action) throw new PolicyViolation("invalid_request", "Unknown read action");
      const check = () => {
        if (tool === "read_note_segments" || ["semantic","hybrid","asset_content","history","daily_note"].includes(action)) {
          this.ensureOperation("read", confirmed);
        }
        if (action === "export_md" || action === "export_html") this.ensureOperation("export", confirmed);
        if (tool === "search_notes" || action === "backlinks" || action === "outgoing") {
          this.ensureOperation("search", confirmed);
        }
      };
      check();
      const policy = this.policy;
      try {
        const allowed = await this.indexedNotebookIds();
        const target = tool === "search_notes" ? input.rootDocumentId : input.documentId;
        const document = target === undefined ? undefined :
          (await this.assertExactDocumentAllowed(exactId(target))).document;
        check();
        if (policy !== this.policy) throw new PolicyViolation("state_changed", "Access changed before retrieval");
        let result: unknown;
        if (search && search !== "notes") {
          result = await discoverNotes(this.client, search, input, allowed, document);
        } else if (read && read !== "window" && document) {
          result = await inspectNote(this.client, read, input, document, allowed, policy.safety.longDocument);
        } else {
          throw new PolicyViolation("invalid_request", "Select a document and a valid read action");
        }
        if (document) {
          const latest = (await this.assertExactDocumentAllowed(document.id)).document;
          if (latest.box !== document.box || latest.path !== document.path || latest.updated !== document.updated) {
            throw new PolicyViolation("state_changed", "Document changed during retrieval");
          }
        }
        const current = await this.indexedNotebookIds();
        check();
        if (policy !== this.policy || current.join(",") !== allowed.join(",")) {
          throw new PolicyViolation("state_changed", "Access changed during retrieval");
        }
        return result;
      } catch (error) {
        if (error instanceof PolicyViolation) throw error;
        if (error instanceof ReadActionError) throw new PolicyViolation(error.code, error.message);
        // Kernel errors may include SQL, notebook names and untrusted query text.
        throw new Error("Controlled read unavailable; verify the target and kernel support");
      }
    });
  }

  private async registerSearchTool(): Promise<void> {
    await this.registerTool(
      "search_notes",
      genericToolConfig(
        "Search Allowed Notes",
        "Default: native relevance plus stable literal matches with cursor. search_docs (title/path/alias/memo/tag/ID), recent, fulltext, bookmarks, statistics (counts by block type), databases, assets (names), asset_content (scan indexed attachment text, follow nextPage even on no hits). daily_note or history require notebookId. semantic/hybrid require explicit approval for provider data transfer. Discovery never proves complete reading.",
        {
          type: "object",
          properties: {
            action: { type: "string", enum: TOOL_ACTIONS.search_notes },
            allowExternal: { type: "boolean", description: "Only semantic/hybrid. Set with confirmed after approval for possible external embedding and reranking of queries and candidate data, which can incur charges." },
            created: { type: "string", description: "history only: timestamp from a previous history response to list its entries." },
            page: { type: "integer", minimum: 1, description: "1-based, except notes which uses cursor." },
            query: {
              type: "string",
              description: "1–256 characters. Required for notes, search_docs, assets, asset_content, fulltext, semantic and hybrid.",
            },
            notebookId: {
              type: "string",
              description:
                "Optional allowed notebook ID to narrow the search.",
            },
            rootDocumentId: {
              type: "string",
              description:
                "Optional exact document ID; restricts results to that document and its descendant documents.",
            },
            limit: {
              type: "number",
              description: "Maximum results per page, 1-50. Default 20.",
            },
            cursor: {
              type: "string",
              description:
                "Opaque continuation cursor from nextCursor. Binds the query text, scope, and accessible-notebook set; a mismatched cursor must restart from the first page.",
            },
            confirmed: confirmedProperty(),
          },
          additionalProperties: false,
        },
        true,
      ),
      async (input) => {
        if (input.action !== undefined && input.action !== "notes") return this.combinedRead("search_notes", input);
        const confirmed = input.confirmed === true;
        return this.runTool(
          "search",
          true,
          { confirmed },
          async () => {
            this.ensureOperation("search", confirmed);
            const startPolicy = this.policy;
            if (input.allowExternal !== undefined || input.created !== undefined) {
              throw new PolicyViolation("invalid_request", "Select the corresponding action");
            }
            if (input.page !== undefined) throw new PolicyViolation("invalid_request", "Use cursor for notes");
            const query = stringInput(input.query, "query", {
              maxLength: 256,
            }).trim();
            const limit = boundedInteger(input.limit, 20, 1, 50);
            let notebookIds = await this.accessibleNotebookIds();
            if (input.notebookId !== undefined) {
              const notebook = await this.assertNotebookAllowed(
                input.notebookId,
              );
              notebookIds = [notebook.id];
            }
            if (notebookIds.length === 0) {
              return { count: 0, matches: [] };
            }
            const accessSha = await computeAccessFingerprint(notebookIds);
            const rootDocumentId = optionalString(input.rootDocumentId);
            let scope:
              | { rootDocumentId: string; directory: string; notebookId: string }
              | undefined;
            if (rootDocumentId) {
              const context = await this.assertExactDocumentAllowed(
                rootDocumentId,
                "rootDocumentId",
              );
              scope = {
                rootDocumentId: context.document.id,
                directory: context.document.path.replace(/\.sy$/i, ""),
                notebookId: context.document.box,
              };
            }
            const rawCursor = optionalString(input.cursor);
            const cursor = rawCursor ? decodeSearchCursor(rawCursor) : undefined;
            if (rawCursor && !cursor) {
              throw new PolicyViolation(
                "invalid_request",
                "cursor is not a valid search continuation token",
              );
            }
            if (
              cursor &&
              (cursor.q !== query ||
                cursor.notebookId !== optionalString(input.notebookId) ||
                cursor.rootDocumentId !== rootDocumentId ||
                cursor.accessSha !== accessSha)
            ) {
              throw new PolicyViolation(
                "invalid_request",
                "cursor does not match the current query, scope, or accessible notebooks; restart from the first page",
              );
            }

            // The relevance channel may have a different order and tokenization.
            // Never feed its results into the legacy cursor or scope receipts.
            const rank = async () => {
              if (cursor || scope || input.action === "notes") return {};
              const boxes = (await this.indexedNotebookIds()).filter(id => notebookIds.includes(id));
              if (!boxes.length) return {};
              try {
                const hits = await indexedSearch(this.client, query, boxes, 1, Math.min(limit,10));
                return { rankedMatches: hits.matches, moreRanked: hits.more };
              } catch (error) {
                if (error instanceof ReadActionError) throw new PolicyViolation(error.code,error.message);
                return { rankingUnavailable:true };
              }
            };
            const [ranked, pageRows] = await Promise.all([rank(), this.client.sql<{ document_id: string }>(
              buildSearchDocumentPageSql({
                query,
                notebookIds,
                limit,
                afterDocumentId: cursor?.afterDocumentId,
                scope,
              }),
            )]);
            const recheck = () => {
              this.ensureOperation("search", confirmed);
              if (this.policy !== startPolicy || notebookIds.some(id => !isNotebookAllowed(id,this.policy))) {
                throw new PolicyViolation("state_changed", "Access changed during search");
              }
            };
            recheck();
            const moreDocuments = pageRows.length > limit;
            const page = pageRows.slice(0, limit).map((row) => row.document_id);
            if (page.length === 0) {
              return { ...ranked, count: 0, moreDocuments: false, matches: [] };
            }
            const rows = await this.client.sql<SearchMatchRow>(
              buildSearchMatchedBlocksSql({
                query,
                notebookIds,
                documentIds: page,
                scope,
              }),
            );
            const matches = pickBestMatchPerDocument(rows).map((row) => ({
              documentId: row.document_id,
              matchedBlockId: row.matched_id,
              notebookId: row.box,
              title: row.title,
              hPath: row.hpath,
              tags: splitStoredTags(row.tags),
              snippet: row.snippet.slice(0, 360),
              blockType: row.block_type,
              updated: row.updated,
            }));
            const nextCursor =
              moreDocuments && page.length > 0
                ? encodeSearchCursor({
                    q: query,
                    notebookId: optionalString(input.notebookId),
                    rootDocumentId,
                    accessSha,
                    afterDocumentId: page[page.length - 1],
                  })
                : undefined;
            if (matches.length !== page.length || matches.some((match, index) => match.documentId !== page[index])) {
              throw new PolicyViolation("state_changed", "search matches changed between document selection and snippet read; restart the search");
            }
            recheck();
            return { ...ranked, count: matches.length, moreDocuments, nextCursor, matches };
          },
        );
      },
    );
  }

  private async readDocumentResult(
    documentIdValue: unknown,
    maxCharsValue: unknown,
    confirmed: boolean,
    offsetValue?: unknown,
    expectedHashValue?: unknown,
    scopeSessionIdValue?: unknown,
  ): Promise<Record<string, unknown>> {
    this.ensureOperation("read", confirmed);
    const scopeSessionId = optionalString(scopeSessionIdValue);
    if (scopeSessionId) {
      await this.coverage.load();
      const session = this.coverage.getSession(scopeSessionId);
      if (!session || session.state !== "active") {
        throw new PolicyViolation(
          "invalid_request",
          `unknown scope session: ${scopeSessionId}`,
        );
      }
    }
    let context: DocumentContext;
    try {
      context = await this.assertDocumentAllowed(documentIdValue);
    } catch (error) {
      if (
        scopeSessionId &&
        error instanceof PolicyViolation &&
        (error.code === "operation_denied" ||
          error.code === "notebook_denied")
      ) {
        // Permission was withdrawn mid-task: mark the scope document so the
        // session reports blocked instead of silently staying pending.
        this.markScopeDocumentBestEffort(
          scopeSessionId,
          documentIdValue,
          "blocked",
          error.message,
        );
      }
      throw error;
    }
    const maxChars = boundedInteger(
      maxCharsValue,
      20_000,
      1_000,
      50_000,
    );
    const offset = offsetValue === undefined ? 0 : offsetValue;
    if (typeof offset !== "number" || !Number.isSafeInteger(offset) || offset < 0) {
      throw new PolicyViolation("invalid_request", "offset must be a non-negative safe integer");
    }
    const expectedContentHash = optionalSha256(expectedHashValue);
    if (offset > 0 && !expectedContentHash) {
      throw new PolicyViolation(
        "invalid_request",
        "offset pages require the expectedContentHash returned by the first page",
      );
    }
    if (scopeSessionId) {
      this.requireScopeDocument(scopeSessionId, context.document.id);
    }
    const exported = await this.client.exportMarkdown(
      context.document.id,
    );
    // Stateless version binding: every page re-derives the hash of the full
    // export and continues only against the same version. Pages can never
    // splice two different document versions together.
    const contentHash = await computeContentHash(exported.content);
    if (expectedContentHash && expectedContentHash !== contentHash) {
      if (scopeSessionId) {
        this.markScopeDocumentBestEffort(
          scopeSessionId,
          context.document.id,
          "changed",
          "content hash changed between pages",
        );
      }
      throw new PolicyViolation(
        "state_changed",
        "note content changed since the first page; restart this document from offset 0",
      );
    }
    let page: ReturnType<typeof slicePage>;
    try { page = slicePage(exported.content, offset, maxChars); }
    catch (error) { throw new PolicyViolation("invalid_request", error instanceof Error ? error.message : String(error)); }
    this.ensureOperation("read", confirmed);
    await this.assertDocumentAllowed(context.document.id);
    let pageReceipt: Awaited<ReturnType<CoverageStore["recordReadPage"]>> | undefined;
    let coverageError: string | undefined;
    if (scopeSessionId) {
      try {
        pageReceipt = await this.coverage.recordReadPage({
          sessionId: scopeSessionId,
          documentId: context.document.id,
          updated: context.document.updated,
          contentHash,
          contentLength: exported.content.length,
          start: offset,
          end: offset + page.content.length,
        });
      } catch (error) {
        coverageError = error instanceof Error ? error.message : String(error);
      }
    }
    return {
      documentId: context.document.id,
      notebookId: context.document.box,
      title: context.document.content,
      hPath: exported.hPath || context.document.hpath,
      tags: splitStoredTags(context.document.tag),
      content: page.content,
      format: exported.format ?? "markdown",
      pageReceipt,
      coverageError,
      offset,
      /** SHA-256 of the full export this page was cut from. */
      contentHash,
      /** Full-export length in UTF-16 code units. */
      contentLength: exported.content.length,
      nextOffset: page.nextOffset,
      truncated: page.nextOffset !== null,
      created: context.document.created,
      updated: context.document.updated,
    };
  }

  private async extension(input: Record<string,unknown>,write:boolean) {
    const action=(write ? TOOL_ACTIONS.update_note : TOOL_ACTIONS.read_note).find(v=>v===input.action);
    const confirmed=input.confirmed===true;
    const preview=write && input.previewToken===undefined;
    const meta:ToolRunMetadata={confirmed,preview};
    const rawOp=(input.params as Record<string,unknown>|undefined)?.operation;
    const op=action && extensionOperations[action]?.[write?"write":"read"]?.find(name=>name===rawOp);
    const policy=this.policy;
    return this.runTool(`${write?"update_note":"read_note"}.${action??"invalid"}.${op??"invalid"}`,!write,meta,async()=>{
      let executing=false;
      try {
        if (!action || action==="read" || action==="update" || !op) {
          throw new PolicyViolation("invalid_request","Choose a supported action and params.operation");
        }
        only(input,["documentId","action","params","confirmed",...(write?["previewToken"]:[])]);
        const args=object(input.params);
        if(JSON.stringify(args).length>800000) throw new PolicyViolation("invalid_request","Request too large");
        const required=new Set<ControlledOperation>();
        const check=(...ops:ControlledOperation[])=>{
          for (const permission of ops) required.add(permission);
          if(policy!==this.policy) throw new PolicyViolation("state_changed","Access policy changed");
          for (const permission of required) {
            if(preview && permission!=="read" && permission!=="search") this.ensureOperationCanPreview(permission);
            else this.ensureOperation(permission,confirmed);
          }
        };
        check("read");
        if(write) {
          check(action==="export_file" ? "export" : action==="attachment"||action==="image"||action==="pdf" ? "append" : "update");
          if(!preview && !confirmed) throw new PolicyViolation("confirmation_required","Confirm the exact preview first");
        }
        if(action==="query" || action==="history" || action==="snapshot") check("search");
        const doc=(await this.assertExactDocumentAllowed(input.documentId)).document;
        const identity=async()=>{
          const all=await this.listAllNotebooks();
          const allowed=all.filter(n=>!n.closed && !n.encrypted && isNotebookAllowed(n.id,policy))
            .map(n=>exactId(n.id)).sort();
          if(!allowed.includes(doc.box)) throw new PolicyViolation("notebook_denied","Notebook unavailable");
          const whole=policy.access.mode==="denylist" && !policy.access.selectedNotebookIds.length &&
            all.length===allowed.length;
          return {allowed,whole};
        };
        const {allowed,whole}=await identity();
        const recheck=async()=>{
          const [current,scope]=await Promise.all([this.assertExactDocumentAllowed(doc.id),identity()]);
          check();
          if(current.document.box!==doc.box || current.document.path!==doc.path || scope.whole!==whole ||
            scope.allowed.join(",")!==allowed.join(",")) throw new PolicyViolation("state_changed","Target or notebook selection changed");
        };
        meta.documentId=doc.id;
        meta.notebookId=doc.box;
        check();
        const ctx:Extension={api:this.api,client:this.client,doc,allowed,whole,write,params:args,op,check,recheck};
        const plan=await (action==="database"?database(ctx):
          action==="query"?query(ctx):
          action==="image"||action==="pdf"||action==="attachment"?media(ctx,action,this.uploads):
          action==="export_file"?fileExport(ctx):
          action==="template"?templates(ctx):
          action==="history"?docHistory(ctx):workspace(ctx,action));
        await recheck();
        if("read" in plan) {
          if(write) throw new PolicyViolation("invalid_request","Read-only operation");
          return {...plan.read,action,operation:op,documentId:doc.id};
        }
        if(!write) throw new PolicyViolation("operation_denied","Use the write entry and preview first");
        const source=await this.client.getBlockKramdown(doc.id);
        if (!source) throw new PolicyViolation("state_changed","Source snapshot unavailable");
        const fingerprint=await digest({action,params:args,allowed,doc:snapshotDocument(doc),state:plan.state,
          source:await computeContentHash(source),
          policy:await computePolicyFingerprint(policy)});
        await recheck();
        if(preview) {
          const token=this.saveStructurePreview<ExtensionPreview>({kind:"extension",fingerprint});
          return {action,operation:op,documentId:doc.id,previewToken:token.token,expiresAt:token.expiresAt,
            impact:plan.impact,permissions:[...required],writeExecuted:false,confirmationRequired:true};
        }
        const prior=this.consumeStructurePreview<ExtensionPreview>(input.previewToken,"extension");
        if(prior.fingerprint!==fingerprint) throw new PolicyViolation("state_changed","Request, policy or source changed since preview");
        executing=true;
        const result=await plan.run();
        if(action!=="sync" && !(action==="snapshot" && op==="checkout")) await recheck();
        return {...result,action,operation:op,documentId:doc.id,writeExecuted:true};
      } catch (e) {
        if(e instanceof ExtensionFailure && (!executing || e.code==="verification_failed" || e.code==="outcome_unknown")) {
          throw new PolicyViolation(e.code,e.message);
        }
        if(executing) throw new PolicyViolation("outcome_unknown","Execution or readback uncertain. Inspect before any retry");
        if(e instanceof PolicyViolation) throw e;
        if(e instanceof ReadActionError) throw new PolicyViolation(e.code,e.message);
        throw new PolicyViolation("capability_unavailable","Check the selected record, kernel API and native exposure settings");
      }
    });
  }

  private async registerReadTool(): Promise<void> {
    await this.registerTool(
      "read_note",
      genericToolConfig(
        "Read Allowed Note",
        "Default: scoped Markdown with version-bound UTF-16 pagination and optional coverage receipts. Extension actions use exact documentId plus params.operation from get_policy.extensionOperations. Extension reads never record coverage.",
        {
          type: "object",
          properties: {
            action:{type:"string",enum:TOOL_ACTIONS.read_note},
            params:{type:"object",properties:{operation:{type:"string"}},required:["operation"],additionalProperties:true},
            documentId: {
              type: "string",
              description: "Document ID. Only ordinary reads also accept a block ID.",
            },
            maxChars: {
              type: "number",
              description:
                "Maximum Markdown characters returned per page, 1000-50000.",
            },
            offset: {
              type: "number",
              description:
                "UTF-16 offset of this page's first character; must equal the previous page's nextOffset. Requires expectedContentHash.",
            },
            expectedContentHash: {
              type: "string",
              description:
                "contentHash from the document's first page. Any mismatch fails state_changed and the document must be restarted at offset 0.",
            },
            scopeSessionId: {
              type: "string",
              description:
                "Coverage session from open_scope_read. Confirm each received pageReceipt with ack_scope_read; exported pages alone never complete coverage.",
            },
            confirmed: confirmedProperty(),
          },
          required: ["documentId"],
          additionalProperties: false,
        },
        true,
      ),
      async (input) => {
        if ((input.action!==undefined && input.action!=="read") || input.params!==undefined) return this.extension(input,false);
        const confirmed = input.confirmed === true;
        const documentId =
          typeof input.documentId === "string"
            ? input.documentId
            : undefined;
        return this.runTool(
          "read",
          true,
          { documentId, confirmed },
          () =>
            this.readDocumentResult(
              input.documentId,
              input.maxChars,
              confirmed,
              input.offset,
              input.expectedContentHash,
              input.scopeSessionId,
            ),
        );
      },
    );
  }

  /** Structured creation never invokes legacy name resolution, even on
   * unsupported kernels. Retain the proposed ID for uncertain outcomes. */
  private async createByParent(
    notebook: NotebookSummary, input: Record<string, unknown>, title: string,
    markdown: string, confirmed: boolean,
  ) {
    if (input.parentPath !== undefined || notebook.closed || notebook.encrypted) {
      throw new PolicyViolation("invalid_request", "Use only parentDocumentId in an open, unencrypted notebook");
    }
    const parent = (await this.assertExactDocumentAllowed(input.parentDocumentId, "parentDocumentId")).document;
    if (parent.box !== notebook.id) {
      throw new PolicyViolation("notebook_denied", "Parent must belong to the target notebook");
    }
    const now = new Date();
    const stamp = [now.getFullYear(), now.getMonth() + 1, now.getDate(), now.getHours(),
      now.getMinutes(), now.getSeconds()].map(n => String(n).padStart(2, "0")).join("");
    const id = `${stamp}-${this.createPreviewToken().slice(-7)}`;
    this.ensureOperation("create", confirmed);
    if (!isNotebookAllowed(notebook.id, this.policy)) throw new PolicyViolation("notebook_denied", "Access changed");
    let created: { id: string };
    try {
      created = await this.client.post("/api/filetree/createDocByParent", {
        notebook: notebook.id, parentID: parent.id, id, title: { format: "plain", text: title }, markdown,
      });
    } catch {
      throw new PolicyViolation("outcome_unknown",
        `Structured creation unconfirmed (documentId=${id}); check kernel support and read back before retrying. No path fallback.`);
    }
    if (created?.id !== id) throw new PolicyViolation("outcome_unknown",
      `Unexpected creation response (documentId=${id}); do not auto-retry`);
    await this.waitForStructureState(id, row => row.id === id && row.type === "d" &&
      row.box === notebook.id && documentParentId(row) === parent.id && row.content === title,
      { newlyCreated: true });
    if (!isNotebookAllowed(notebook.id, this.policy) || !evaluateOperation(this.policy, "create", confirmed).allowed) {
      throw new PolicyViolation("verification_failed", "Access changed after creation. Tags skipped; do not auto-retry");
    }
    return {
      documentId: id, notebookId: notebook.id, title, parentDocumentId: parent.id, placementVerified: true,
      ...await this.applyTagsAfterBodyWrite(id, "create", input.tagging, false),
    };
  }

  private async createNativeNote(action: "duplicate" | "daily_note", input: Record<string,unknown>) {
    const confirmed = input.confirmed === true;
    return this.runTool(`create_note.${action}`,false,{confirmed},async () => {
      const check = () => {
        this.ensureOperation("read",confirmed);
        this.ensureOperation("create",confirmed);
      };
      check();
      const policy = this.policy;
      const keys = ["notebookId","action","tagging","confirmed"];
      if (action === "duplicate") keys.push("sourceDocumentId","expectedContentHash");
      if (Object.keys(input).some(k => !keys.includes(k))) {
        throw new PolicyViolation("invalid_request","Use only parameters specific to this native creation action");
      }
      const notebook = await this.assertNotebookAllowed(input.notebookId);
      if (notebook.closed || notebook.encrypted) throw new PolicyViolation("notebook_denied","Notebook unavailable");
      const nb = notebook.id;
      const source = action === "duplicate" ?
        (await this.assertExactDocumentAllowed(input.sourceDocumentId,"sourceDocumentId")).document : undefined;
      if (source && source.box !== nb) throw new PolicyViolation("notebook_denied","Duplicate within a single notebook");
      if (!source) {
        const today = await dailyInfo(this.client,nb);
        if (today.existed) return {...today,created:false,writeExecuted:false};
        const config = await this.client.post<{box:string;conf:{dailyNoteTemplatePath:string}}>(
          "/api/notebook/getNotebookConf",{notebook:nb});
        if (config.box !== nb || config.conf?.dailyNoteTemplatePath !== "") {
          throw new PolicyViolation("operation_denied","Automatic creation requires an empty daily template setting");
        }
      }
      if (!confirmed) throw new PolicyViolation("confirmation_required","Approve creation in this notebook first");
      await this.ensureTagDecisionReady("create",input.tagging);
      if (source) {
        const expected = optionalSha256(input.expectedContentHash);
        if (!expected) throw new PolicyViolation("invalid_request","Duplicate requires read_note.contentHash");
        const content = await this.client.exportMarkdown(source.id);
        const latest = (await this.assertExactDocumentAllowed(source.id)).document;
        if (latest.path !== source.path || latest.box !== nb || await computeContentHash(content.content) !== expected) {
          throw new PolicyViolation("state_changed","Source changed before duplication");
        }
      }
      check();
      if (this.policy !== policy) throw new PolicyViolation("state_changed","Policy changed before creation");
      let id: string;
      try {
        const response = source
          ? await this.client.post<{id:string;notebook:string}>("/api/filetree/duplicateDoc",{id:source.id})
          : await this.client.post<{id:string}>("/api/filetree/createDailyNote",{notebook:nb,app:"siyuanmaster"});
        id = assertSiyuanId(response.id,"createdId");
        if (source && (id === source.id || !("notebook" in response) || response.notebook !== nb)) throw new Error();
      } catch {
        throw new PolicyViolation("outcome_unknown","Creation response unconfirmed; inspect the notebook, do not auto-retry");
      }
      const doc = await this.waitForStructureState(id,row => row.id === id && row.box === nb && row.type === "d" &&
        (!source || documentParentId(row) === documentParentId(source)),{newlyCreated:true});
      if (policy !== this.policy || !isNotebookAllowed(nb,this.policy)) {
        throw new PolicyViolation("verification_failed","Access changed after creation; do not auto-retry");
      }
      if (!source) {
        const today = await dailyInfo(this.client,nb).catch(() => undefined);
        if (today?.documentId !== id) throw new PolicyViolation("verification_failed","Daily note changed; do not auto-retry");
      }
      return {action,notebookId:nb,documentId:id,title:doc.content,placementVerified:true,
        writeExecuted:true, ...(source ? {created:true,sourceDocumentId:source.id} : {existedAtLookup:false}),
        ...await this.applyTagsAfterBodyWrite(id,"create",input.tagging,false)};
    });
  }

  private async registerCreateTool(): Promise<void> {
    await this.registerTool(
      "create_note",
      genericToolConfig(
        "Create Note in Allowed Notebook",
        "Create (default) requires title and markdown. duplicate uses sourceDocumentId and expectedContentHash to copy one document beside its source. daily_note opens or creates today without a custom template. Confirm before native creation. Always check tag policy.",
        {
          type: "object",
          properties: {
            notebookId: { type: "string" },
            action: { type: "string", enum: TOOL_ACTIONS.create_note },
            sourceDocumentId: {type:"string"},
            expectedContentHash: {type:"string"},
            title: { type: "string" },
            parentDocumentId: {
              type: "string",
              description: "Prefer an exact parent document ID in this notebook. Exclusive with parentPath. Requires createDocByParent; never falls back to path lookup.",
            },
            parentPath: {
              type: "string",
              description:
                "Optional human-readable parent path such as /AI/Memory.",
            },
            markdown: { type: "string" },
            tagging: taggingProperty(),
            confirmed: confirmedProperty(),
          },
          required: ["notebookId"],
          additionalProperties: false,
        },
        false,
      ),
      async (input) => {
        if (input.action === "duplicate" || input.action === "daily_note") return this.createNativeNote(input.action,input);
        const confirmed = input.confirmed === true;
        const notebookId =
          typeof input.notebookId === "string"
            ? input.notebookId
            : undefined;
        const markdown =
          typeof input.markdown === "string"
            ? input.markdown
            : undefined;
        return this.runTool(
          "create",
          false,
          {
            notebookId,
            confirmed,
            contentLength: markdown?.length,
          },
          async () => {
            this.ensureOperation("create", confirmed);
            if ((input.action !== undefined && input.action !== "create") ||
                input.sourceDocumentId !== undefined || input.expectedContentHash !== undefined) {
              throw new PolicyViolation("invalid_request","Choose a supported creation action");
            }
            const notebook = await this.assertNotebookAllowed(
              input.notebookId,
            );
            const title = stringInput(input.title, "title", {
              maxLength: 256,
            });
            const content = stringInput(input.markdown, "markdown", {
              allowEmpty: true,
              maxLength: MAX_MARKDOWN_LENGTH,
            });
            await this.ensureTagDecisionReady(
              "create",
              input.tagging,
            );
            if (input.parentDocumentId !== undefined) {
              return this.createByParent(notebook, input, title, content, confirmed);
            }
            const documentId = await this.runBodyWrite(
              () =>
                this.client.createDocument({
                  notebookId: notebook.id,
                  title,
                  parentPath:
                    typeof input.parentPath === "string"
                      ? input.parentPath
                      : undefined,
                  markdown: content,
                }),
              "create_note body write",
            );
            const tagResult = await this.applyTagsAfterBodyWrite(
              documentId,
              "create",
              input.tagging,
              false,
            );
            return {
              documentId,
              notebookId: notebook.id,
              title: title.trim(),
              ...tagResult,
            };
          },
        );
      },
    );
  }

  private async nativeAppend(input: Record<string,unknown>) {
    const confirmed = input.confirmed === true;
    const action = TOOL_ACTIONS.append_note.find(a => a === input.action);
    const preview = input.validateOnly === true;
    return this.runTool(`append_note.${action ?? "invalid"}`,false,{confirmed,preview},async () => {
      if (!action || action === "append") throw new PolicyViolation("invalid_request","Unknown append action");
      const upload = action === "upload_asset";
      const check = () => {
        this.ensureOperation("read",confirmed);
        if (preview) this.ensureOperationCanPreview("append");
        else this.ensureOperation("append",confirmed);
      };
      check();
      const allowed = ["confirmed","validateOnly","documentId","action","expectedContentHash",
        ...(upload ? ["fileName","base64","expectedFileHash"] : ["markdown","tagging"]),
        ...(!upload && action !== "prepend" ? ["anchorBlockId"] : [])];
      if (Object.keys(input).some(k => !allowed.includes(k)) ||
          (input.validateOnly !== undefined && typeof input.validateOnly !== "boolean")) {
        throw new PolicyViolation("invalid_request","Unexpected append parameters");
      }
      const policy = this.policy;
      const doc = (await this.assertExactDocumentAllowed(input.documentId)).document;
      const nb = await this.assertNotebookAllowed(doc.box);
      if (nb.closed || nb.encrypted) throw new PolicyViolation("notebook_denied","Notebook unavailable");
      const expected = optionalSha256(input.expectedContentHash);
      if (!expected) throw new PolicyViolation("invalid_request","Pass the current read_note.contentHash");
      const content = upload ? "" : stringInput(input.markdown,"markdown",{maxLength:policy.safety.longDocument.maxCharsPerBlock});
      if (/[\r\n]/.test(content)) throw new PolicyViolation("invalid_request","Use a single Markdown paragraph per positioned insertion");
      const anchor = upload || action === "prepend" ? undefined : assertSiyuanId(input.anchorBlockId,"anchorBlockId");
      const validate = async () => {
        if (anchor) {
          const row = await this.client.getBlock(anchor);
          if (row.id !== anchor || row.box !== nb.id || row.root_id !== doc.id || row.type === "d") {
            throw new PolicyViolation("notebook_denied","Select a content block inside this document");
          }
          const list = await this.client.post<Array<{id:string}>>("/api/block/getChildBlocks",{id:doc.id});
          if (!list.some(b => b.id === anchor)) throw new PolicyViolation("invalid_request","Select a top-level anchor");
          if (action === "append_child" && !["b","s","callout"].includes(row.type)) {
            throw new PolicyViolation("invalid_request","Select a quote, super block or callout container");
          }
        }
        const version = await this.client.exportMarkdown(doc.id);
        const document = (await this.assertExactDocumentAllowed(doc.id)).document;
        if (await computeContentHash(version.content) !== expected || document.box !== nb.id ||
            document.path !== doc.path || policy !== this.policy) {
          throw new PolicyViolation("state_changed","Document or policy changed; read it again");
        }
        check();
      };
      try {
        const file = upload ? attachmentPayload(input) : undefined;
        await validate();
        if (preview) return {action,documentId:doc.id,anchorBlockId:anchor,fileName:file?.name,
          byteLength:file?.bytes.length,writeExecuted:false,confirmationRequired:true};
        if (!confirmed) throw new PolicyViolation("confirmation_required","Approve this exact insertion or attachment before executing");
        if (!upload) await this.ensureTagDecisionReady("append",input.tagging,doc.id);
        await validate();
        const result = action === "upload_asset" ? await uploadAttachment(this.api,doc,file!) :
          await insertContent(this.client,doc,action,anchor,content);
        const after = await this.client.getDocumentContext(doc.id).catch(() => undefined);
        if (this.policy !== policy || after?.document.box !== doc.box || !isNotebookAllowed(doc.box,this.policy)) {
          throw new PolicyViolation("verification_failed","Access changed after execution; do not auto-retry");
        }
        return {action,documentId:doc.id,writeExecuted:true,...result,
          ...(!upload ? await this.applyTagsAfterBodyWrite(doc.id,"append",input.tagging,true) : {})};
      } catch (err) {
        if (err instanceof NativeWriteError) throw new PolicyViolation(err.code,err.message);
        throw err;
      }
    });
  }

  private async registerAppendTool(): Promise<void> {
    await this.registerTool(
      "append_note",
      genericToolConfig(
        "Append Markdown to Allowed Note",
        "Default append: add Markdown at document end. For a single paragraph use prepend, insert_before/after a top-level anchorBlockId, or append_child on a quote, callout or super block. upload_asset uploads supplied bytes only, no link insertion. New actions require read_note.contentHash as expectedContentHash, validateOnly previews, confirmed executes once.",
        {
          type: "object",
          properties: {
            action: {type:"string",enum:TOOL_ACTIONS.append_note},
            documentId: { type: "string" },
            markdown: { type: "string" },
            anchorBlockId: {type:"string"},
            fileName: {type:"string"},
            base64: {type:"string",description:"upload_asset only. Up to 512 KiB decoded. Never a local path."},
            expectedFileHash: {type:"string",description:"Lower-case SHA-256 of the decoded file."},
            expectedContentHash: {type:"string",description:"Current contentHash from read_note."},
            validateOnly: {type:"boolean"},
            tagging: taggingProperty(),
            confirmed: confirmedProperty(),
          },
          required: ["documentId"],
          additionalProperties: false,
        },
        false,
      ),
      async (input) => {
        if (input.action !== undefined && input.action !== "append") return this.nativeAppend(input);
        const confirmed = input.confirmed === true;
        const documentId =
          typeof input.documentId === "string"
            ? input.documentId
            : undefined;
        const markdown =
          typeof input.markdown === "string"
            ? input.markdown
            : undefined;
        return this.runTool(
          "append",
          false,
          {
            documentId,
            confirmed,
            contentLength: markdown?.length,
          },
          async () => {
            this.ensureOperation("append", confirmed);
            if (["anchorBlockId","expectedContentHash","validateOnly","fileName","base64","expectedFileHash"]
              .some(key => input[key] !== undefined)) {
              throw new PolicyViolation("invalid_request","Specify a positioned insertion or upload action");
            }
            const context = await this.assertDocumentAllowed(
              input.documentId,
            );
            const content = stringInput(input.markdown, "markdown", {
              maxLength: MAX_MARKDOWN_LENGTH,
            });
            await this.ensureTagDecisionReady(
              "append",
              input.tagging,
              context.document.id,
            );
            await this.runBodyWrite(
              () => this.client.appendMarkdown(context.document.id, content),
              `append_note body write (documentId=${context.document.id})`,
            );
            const tagResult = await this.applyTagsAfterBodyWrite(
              context.document.id,
              "append",
              input.tagging,
              false,
            );
            return {
              documentId: context.document.id,
              appendedCharacters: content.length,
              ...tagResult,
            };
          },
        );
      },
    );
  }

  private async registerUpdateTool(): Promise<void> {
    await this.registerTool(
      "update_note",
      genericToolConfig(
        "Replace Allowed Note Markdown (Safe Write Transaction)",
        "Default update requires markdown and uses Safe Write Transaction. Extension actions use documentId plus params.operation from get_policy.extensionOperations. First call without previewToken. Only repeat approved, unchanged input with previewToken and confirmed=true.",
        {
          type: "object",
          properties: {
            action:{type:"string",enum:TOOL_ACTIONS.update_note},
            params:{type:"object",properties:{operation:{type:"string"}},required:["operation"],additionalProperties:true},
            previewToken:{type:"string"},
            expectedContentHash: { type: "string", description: "SHA-256 from the completed read_note before composing the replacement. Stops if the read version is stale." },
            documentId: { type: "string" },
            markdown: { type: "string" },
            tagging: taggingProperty(),
            confirmed: confirmedProperty(),
          },
          required: ["documentId"],
          additionalProperties: false,
        },
        false,
      ),
      async (input) => {
        if ((input.action!==undefined && input.action!=="update") || input.params!==undefined || input.previewToken!==undefined) {
          return this.extension(input,true);
        }
        const confirmed = input.confirmed === true;
        const documentId =
          typeof input.documentId === "string"
            ? input.documentId
            : undefined;
        const markdown =
          typeof input.markdown === "string"
            ? input.markdown
            : undefined;
        return this.runTool(
          "update",
          false,
          {
            documentId,
            confirmed,
            contentLength: markdown?.length,
          },
          async () => {
            // Deny is hard-stopped here; confirm is also enforced by the txn.
            if (this.policy.operations.update === "deny") {
              this.ensureOperation("update", confirmed);
            }
            const expected = optionalSha256(input.expectedContentHash);
            if (input.expectedContentHash !== undefined && !expected) {
              throw new PolicyViolation("invalid_request", "expectedContentHash must be a SHA-256 digest");
            }
            const context = expected ? await this.assertExactDocumentAllowed(input.documentId)
              : await this.assertDocumentAllowed(input.documentId);
            const content = stringInput(input.markdown, "markdown", {
              allowEmpty: true,
              maxLength: MAX_MARKDOWN_LENGTH,
            });
            await this.ensureTagDecisionReady(
              "update",
              input.tagging,
              context.document.id,
            );
            const requireConfirmation =
              this.policy.operations.update === "confirm";
            const txn = await runWriteTransaction({
              kind: "update_note",
              confirmed,
              requireConfirmation,
              verifyReadback: (observed) =>
                matchesDocumentReadback(content, observed),
              io: {
                snapshot: async () => {
                  const exported = await this.client.exportMarkdown(
                    context.document.id,
                  );
                  const hash = await computeContentHash(exported.content);
                  if (expected && hash !== expected) throw new Error("Document changed since read_note");
                  return {
                    hash,
                    updated: context.document.updated,
                  };
                },
                verifyCurrent: async () => {
                  const exported = await this.client.exportMarkdown(
                    context.document.id,
                  );
                  const hash = await computeContentHash(exported.content);
                  const latest = await this.assertExactDocumentAllowed(context.document.id);
                  this.ensureOperation("update", confirmed);
                  if (latest.document.box !== context.document.box) throw new Error("Notebook changed");
                  return hash;
                },
                execute: async () => {
                  await this.client.updateDocument(
                    context.document.id,
                    content,
                  );
                },
                readback: async () => {
                  const exported = await this.client.exportMarkdown(
                    context.document.id,
                  );
                  return exported.content;
                },
              },
            });
            if (txn.state === "awaiting_confirmation") {
              throw new PolicyViolation(
                "confirmation_required",
                txn.notice ??
                  "update_note requires confirmed=true after user approval",
              );
            }
            if (txn.state !== "committed") {
              // "definitely not executed" vs "possibly executed" vs
              // "executed but verification failed" — see EditBlockErrorCode.
              const errorCode =
                txn.error === "state_changed" ||
                txn.error === "snapshot_failed"
                  ? "state_changed"
                  : txn.error === "outcome_unknown"
                    ? "outcome_unknown"
                    : txn.error === "readback_mismatch"
                      ? "verification_failed"
                      : "invalid_request";
              throw new PolicyViolation(
                errorCode,
                `${txn.notice ?? `Safe Write Transaction ended in state ${txn.state}`} (txnId=${txn.record.id}, documentId=${context.document.id}; ${
                  errorCode === "outcome_unknown" ||
                  errorCode === "verification_failed"
                    ? "do not auto-retry; read back the document first"
                    : "nothing was written"
                })`,
              );
            }
            const tagResult = await this.applyTagsAfterBodyWrite(
              context.document.id,
              "update",
              input.tagging,
              true,
            );
            return {
              documentId: context.document.id,
              updatedCharacters: content.length,
              txnId: txn.record.id,
              txnState: txn.state,
              verified: true,
              ...tagResult,
            };
          },
        );
      },
    );
  }

  private async registerResolveDocumentTool(): Promise<void> {
    await this.registerTool(
      "resolve_document",
      genericToolConfig(
        "Resolve Document Path (Read-Only Lookup)",
        "Resolves a human-readable path such as /AI/Memory/note to document metadata inside an allowed notebook. Read-only: never mutates notes. Writes must still address targets by exact document/block ID plus expected state.",
        {
          type: "object",
          properties: {
            notebookId: {
              type: "string",
              description: "Allowed notebook ID that owns the path.",
            },
            hPath: {
              type: "string",
              description:
                "Absolute human-readable path such as /AI/Memory/note.",
            },
            confirmed: confirmedProperty(),
          },
          required: ["notebookId", "hPath"],
          additionalProperties: false,
        },
        true,
      ),
      async (input) => {
        const confirmed = input.confirmed === true;
        const notebookId =
          typeof input.notebookId === "string"
            ? input.notebookId
            : undefined;
        return this.runTool(
          "resolve_document",
          true,
          { notebookId, confirmed },
          async () => {
            this.ensureOperation("read", confirmed);
            const notebook = await this.assertNotebookAllowed(
              input.notebookId,
            );
            const hPath = stringInput(input.hPath, "hPath", {
              maxLength: 1024,
            }).trim();
            const segments = hPath.replace(/\/+$/, "").slice(1).split("/");
            if (!hPath.startsWith("/") || segments.some(s=>!s)) throw new PolicyViolation("invalid_request","Expected an absolute document path");
            let resolved: Awaited<ReturnType<typeof resolveDocumentPath>>;
            try {
              const result = await this.client.post<{status:string;resolved?:{id:string;notebook:string;path:string}}>(
                "/api/filetree/resolveDocPath",{notebook:notebook.id,start:{kind:"root"},segments});
              if (result.status !== "resolved" || result.resolved?.notebook !== notebook.id) {
                throw new PolicyViolation("invalid_request","Path missing or ambiguous; select the exact document from the tree");
              }
              const row = (await this.assertExactDocumentAllowed(result.resolved.id)).document;
              if (row.box !== notebook.id || row.path !== result.resolved.path) throw new PolicyViolation("state_changed","Document moved");
              resolved = {documentId:row.id,notebookId:row.box,title:row.content,hPath:row.hpath,path:row.path,updated:row.updated};
            } catch (error) {
              if (!(error instanceof UnsupportedKernelEndpoint)) throw error;
              resolved = await resolveDocumentPath(this.client,notebook.id,hPath);
              const exact = await this.assertExactDocumentAllowed(resolved.documentId);
              if (exact.document.box !== notebook.id) throw new PolicyViolation("state_changed","Document moved");
            }
            this.ensureOperation("read",confirmed);
            return {
              ...resolved,
              lookupOnly: true,
              writeByPath: false,
            };
          },
        );
      },
    );
  }

  private async registerReadNoteSegmentsTool(): Promise<void> {
    await this.registerTool(
      "read_note_segments",
      genericToolConfig(
        "Read Note Segments (Outline + Full Blocks)",
        "Default window: bounded display blocks. For an exact document: overview, outline (native order), tree_stat, children (direct), section, breadcrumb, backlinks/outgoing, get, dom, batch_get (metadata), batch_kramdown (originals with edit hashes), database_fields, media, asset_text, export_md or export_html. HTML is untrusted text. Partial views never count as scope coverage.",
        {
          type: "object",
          properties: {
            action: { type: "string", enum: TOOL_ACTIONS.read_note_segments },
            assetPath: {type:"string", description:"asset_text: exact assetPath returned by media or assets, with the same blockId."},
            maxChars: {type:"integer",description:"Content page size for DOM, indexed attachments and exports."},
            expectedContentHash: {type:"string",description:"Use with offset=nextOffset for subsequent content pages."},
            blockIds: { type: "array", items: { type: "string" }, minItems: 1, maxItems: 20,
              description: "Batch only. Unique content block IDs from this document, in request order." },
            blockId: { type: "string", description: "Required for get, dom, asset_text and database_fields. Optional for children, section, breadcrumb and references." },
            documentId: {
              type: "string",
              description: "Exact document ID. Only window also accepts a block ID.",
            },
            offset: {
              type: "number",
              description: "Block window start offset (0-based).",
            },
            limit: {
              type: "number",
              description:
                "Requested block window size; clamped by policy maxBlocksPerWindow.",
            },
            includeStateHash: {
              type: "boolean",
              description:
                "When true, attach a 64-char lowercase SHA-256 stateHash for each returned window block from getBlockKramdown (not SQL markdown). Default false — zero extra cost.",
            },
            confirmed: confirmedProperty(),
          },
          required: ["documentId"],
          additionalProperties: false,
        },
        true,
      ),
      async (input) => {
        if (input.action !== undefined && input.action !== "window") return this.combinedRead("read_note_segments", input);
        const confirmed = input.confirmed === true;
        const documentId =
          typeof input.documentId === "string"
            ? input.documentId
            : undefined;
        return this.runTool(
          "read_note_segments",
          true,
          { documentId, confirmed },
          async () => {
            this.ensureOperation("read", confirmed);
            if ([input.blockIds,input.blockId,input.assetPath,input.expectedContentHash,input.maxChars].some(v=>v!==undefined)) {
              throw new PolicyViolation("invalid_request", "Select a batch, children or reference action");
            }
            const context = await this.assertDocumentAllowed(
              input.documentId,
            );
            const limits = this.policy.safety.longDocument;
            const offset = boundedInteger(input.offset, 0, 0, 100_000);
            const requestedLimit = boundedInteger(
              input.limit,
              limits.maxBlocksPerWindow,
              1,
              limits.maxBlocksPerWindow,
            );
            const includeStateHash = input.includeStateHash === true;
            const { blocks: rawBlocks, dbTruncated } =
              await this.client.listDocumentBlocks(context.document.id);
            const blocks: BlockRow[] = rawBlocks.map((row) => {
              const blockType =
                row.subtype && /^h[1-6]$/.test(row.subtype)
                  ? row.subtype
                  : row.type;
              const text = (row.markdown || row.content || "").slice(
                0,
                limits.maxCharsPerBlock,
              );
              return {
                blockId: row.id,
                blockType,
                content: text,
                markdown: row.markdown
                  ? row.markdown.slice(0, limits.maxCharsPerBlock)
                  : undefined,
                sort: row.sort,
              };
            });
            const headings = blocks.filter(
              (block) => headingLike(block.blockType),
            );
            const outline = buildOutline(headings).slice(
              0,
              limits.maxOutlineBlocks,
            );
            const window = windowBlocks(blocks, offset, requestedLimit);
            // Window first; stateHash only for returned page (bounded concurrency).
            let pageBlocks = window.page.map((block) => ({
              blockId: block.blockId,
              blockType: block.blockType,
              text: blockDisplayText(block),
              truncated:
                (block.markdown?.length ?? block.content.length) >=
                limits.maxCharsPerBlock,
            }));
            if (includeStateHash) {
              try {
                const ids = pageBlocks.map(b => b.blockId);
                const raw = await blockOriginals(this.client, ids);
                await localRows(this.client,context.document,ids);
                pageBlocks = await Promise.all(pageBlocks.map(async (b,i) => ({
                  ...b, stateHash: await computeContentHash(raw[i]!),
                })));
              } catch (error) {
                if (!(error instanceof UnsupportedKernelEndpoint)) {
                  throw new PolicyViolation("state_changed","Batch content unavailable or selection changed");
                }
                pageBlocks = await attachBlockStateHashes(pageBlocks,
                  id => this.client.getBlockKramdown(id), computeContentHash);
              }
              this.ensureOperation("read", confirmed);
              await this.assertExactDocumentAllowed(context.document.id);
            }
            return {
              documentId: context.document.id,
              notebookId: context.document.box,
              title: context.document.content,
              hPath: context.document.hpath,
              outline,
              outlineTruncated: headings.length > outline.length,
              blocks: pageBlocks,
              offset,
              limit: requestedLimit,
              nextOffset: window.nextOffset,
              /** Count of fetched blocks. When dbTruncated is true this is
               * the fetch cap, NOT the document's true block total. */
              totalBlocks: blocks.length,
              /** Database-level truncation: the document has more blocks
               * than the per-document fetch cap. Later blocks are not
               * available through this tool; do not treat this read as
               * complete. */
              dbTruncated,
              limits: {
                maxBlocksPerWindow: limits.maxBlocksPerWindow,
                maxCharsPerBlock: limits.maxCharsPerBlock,
                maxOutlineBlocks: limits.maxOutlineBlocks,
              },
            };
          },
        );
      },
    );
  }

  private requireScopeDocument(sessionId: string, documentId: string): void {
    const session = this.coverage.getSession(sessionId);
    if (!session) {
      throw new PolicyViolation(
        "invalid_request",
        `unknown scope session: ${sessionId}`,
      );
    }
    if (!session.documents[documentId]) {
      throw new PolicyViolation(
        "invalid_request",
        `document is not part of scope session ${sessionId}`,
      );
    }
  }

  private async readScopeExport(documentId: string): Promise<{ content: string; hPath: string }> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        this.client.exportMarkdown(documentId),
        new Promise<never>((_resolve, reject) => { timer = setTimeout(() => reject(new Error("scope verification read timed out")), 5000); }),
      ]);
    } finally { if (timer !== undefined) clearTimeout(timer); }
  }

  private markScopeDocumentBestEffort(
    sessionId: string,
    documentIdValue: unknown,
    status: "failed" | "truncated" | "changed" | "blocked",
    error?: string,
  ): void {
    try {
      const documentId =
        typeof documentIdValue === "string" ? documentIdValue : "";
      if (!documentId) return;
      void this.coverage.markDocument(sessionId, documentId, status, error).catch(() => undefined);
    } catch {
      // Coverage marking must never mask the original tool error.
    }
  }

  private scopeShardSuggestions(
    members: readonly ScopeMember[],
    rootPath: string | null,
  ): string[] {
    // Deterministic child-root suggestions: direct children of the scope
    // root (or top level when unrooted), by physical path prefix.
    const prefix = rootPath ? rootPath.replace(/\.sy$/i, "") : "";
    const depths = new Map<string, number>();
    const suggestions: string[] = [];
    for (const member of members) {
      const rest = prefix ? member.path.slice(prefix.length + 1) : member.path.slice(1);
      if (!rest) continue;
      const segments = rest.split("/").filter(Boolean);
      if (segments.length < (prefix ? 1 : 2)) continue;
      const childPath = prefix
        ? `${prefix}/${segments[0]}`
        : `/${segments[0].replace(/\.sy$/i, "")}`;
      if (depths.has(childPath)) continue;
      depths.set(childPath, 1);
      suggestions.push(member.id);
      if (suggestions.length >= 10) break;
    }
    return suggestions;
  }

  private async registerScopeReadTools(): Promise<void> {
    await this.registerTool("ack_scope_read", genericToolConfig(
      "Acknowledge Received Scope Pages",
      "Confirms page receipts only after the caller has received the full read_note responses. Updates coverage metadata, never note content. Duplicate confirmations are idempotent; stale receipts require re-reading.",
      { type: "object", properties: {
        sessionId: { type: "string" }, receiptIds: { type: "array", items: { type: "string" }, minItems: 1, maxItems: 100 }, confirmed: confirmedProperty(),
      }, required: ["sessionId", "receiptIds"], additionalProperties: false }, true,
    ), async input => this.runTool("ack_scope_read", true, {}, async () => {
      this.ensureOperation("read", input.confirmed === true);
      await this.coverage.load();
      const sessionId = stringInput(input.sessionId, "sessionId", { maxLength: 64 });
      const session = this.coverage.getSession(sessionId);
      if (!session) throw new PolicyViolation("invalid_request", "unknown scope session");
      await this.assertNotebookAllowed(session.notebookId);
      const ids = stringArrayInput(input.receiptIds, "receiptIds", 100, 128);
      if (!ids.length) throw new PolicyViolation("invalid_request", "receiptIds must not be empty");
      // Re-check live document access before acknowledging a receipt from an earlier request.
      for (const id of new Set(session.receipts?.filter(receipt => ids.includes(receipt.receiptId)).map(receipt => receipt.documentId))) {
        const context = await this.assertDocumentAllowed(id);
        if (context.document.box !== session.notebookId) throw new PolicyViolation("state_changed", "receipt document moved out of the session notebook");
      }
      this.ensureOperation("read", input.confirmed === true);
      await this.assertNotebookAllowed(session.notebookId);
      const updated = await this.coverage.acknowledge(sessionId, ids);
      return { sessionId, acknowledged: ids.length, counts: scopeCounts(updated), complete: false, requiresVerification: true };
    }));

    await this.registerTool("close_scope_read", genericToolConfig(
      "Close A Scope Read Session",
      "Closes an explicitly identified abandoned coverage session and releases its active slot. Keeps progress history; never modifies notes. Returns no notebook or document details, including after notebook access is revoked.",
      { type: "object", properties: { sessionId: { type: "string" }, confirmed: confirmedProperty() }, required: ["sessionId"], additionalProperties: false }, true,
    ), async input => this.runTool("close_scope_read", true, {}, async () => {
      this.ensureOperation("read", input.confirmed === true);
      const sessionId = stringInput(input.sessionId, "sessionId", { maxLength: 64 });
      await this.coverage.close(sessionId);
      return { sessionId, closed: true, complete: false };
    }));

    await this.registerTool(
      "open_scope_read",
      genericToolConfig(
        "Open Or Resume A Scope Read",
        "Records the complete document list of one allowed notebook or one exact document subtree and returns a coverage session. Every member (the root document included) must be fully read via read_note with scopeSessionId before the scope counts as complete. Resumes the existing session when the scope fingerprint still matches; rejects oversized scopes with child-root shard suggestions instead of trimming.",
        {
          type: "object",
          properties: {
            notebookId: {
              type: "string",
              description: "Allowed notebook ID whose full tree defines the scope.",
            },
            rootDocumentId: {
              type: "string",
              description:
                "Optional exact document ID; the scope becomes that document plus all its descendants.",
            },
            confirmed: confirmedProperty(),
          },
          required: ["notebookId"],
          additionalProperties: false,
        },
        true,
      ),
      async (input) => {
        const confirmed = input.confirmed === true;
        const notebookId =
          typeof input.notebookId === "string"
            ? input.notebookId
            : undefined;
        return this.runTool(
          "open_scope_read",
          true,
          { notebookId, confirmed },
          async () => {
            this.ensureOperation("read", confirmed);
            const notebook = await this.assertNotebookAllowed(input.notebookId);
            const rootDocumentId = optionalString(input.rootDocumentId);
            const rootContext = rootDocumentId
              ? await this.assertExactDocumentAllowed(
                  rootDocumentId,
                  "rootDocumentId",
                )
              : undefined;
            if (rootContext && rootContext.document.box !== notebook.id) {
              throw new PolicyViolation(
                "invalid_request",
                "rootDocumentId does not belong to notebookId",
              );
            }
            const members = await this.client.listScopeMembers({
              notebookId: notebook.id,
              parentDocument: rootContext?.document,
            });
            if (members.length > MAX_SCOPE_DOCUMENTS) {
              throw new PolicyViolation(
                "invalid_request",
                `scope has ${members.length} documents, above the ${MAX_SCOPE_DOCUMENTS} per-session cap; open child-root shard scopes instead (suggestions: ${this.scopeShardSuggestions(members, rootContext?.document.path ?? null).join(", ") || "none at the first level"})`,
              );
            }
            const scopeFingerprint = await computeScopeFingerprint(
              {
                notebookId: notebook.id,
                rootDocumentId: rootContext?.document.id ?? null,
              },
              members,
            );
            const { session, resumed } = await this.coverage.openScope({
              notebookId: notebook.id,
              rootDocumentId: rootContext?.document.id ?? null,
              scopeFingerprint,
              members,
            });
            const pending = Object.entries(session.documents)
              .filter(([, document]) => document.status === "pending" && !documentComplete(document))
              .map(([id, document]) => ({
                documentId: id,
                path: document.path,
                updated: document.updated,
              }))
              .slice(0, SCOPE_NEXT_DOCUMENTS);
            return {
              sessionId: session.sessionId,
              resumed,
              scopeFingerprint,
              documentCount: Object.keys(session.documents).length,
              capacity: { maxDocumentsPerSession: MAX_SCOPE_DOCUMENTS },
              nextDocuments: pending,
            };
          },
        );
      },
    );

    await this.registerTool(
      "scope_read_status",
      genericToolConfig(
        "Scope Read Coverage Status",
        "Reports acknowledged coverage and verifies full export hashes in batches. Continue with nextVerificationCursor until complete=true; without a cursor starts a fresh verification. Completion is evidence of caller acknowledgement and per-document versions checked during verifiedStartedAt..verifiedAt, not proof of model understanding or an atomic cross-document snapshot.",
        {
          type: "object",
          properties: {
            sessionId: {
              type: "string",
              description: "Session ID returned by open_scope_read.",
            },
            includeDocuments: {
              type: "boolean",
              description:
                "Include a bounded per-document status list (first 200 documents).",
            },
            verificationCursor: { type: "string", description: "nextVerificationCursor from the preceding batch; omit to start fresh hash verification." },
            confirmed: confirmedProperty(),
          },
          required: ["sessionId"],
          additionalProperties: false,
        },
        true,
      ),
      async (input) => {
        const confirmed = input.confirmed === true;
        return this.runTool(
          "scope_read_status",
          true,
          { sessionId: optionalString(input.sessionId), confirmed },
          async () => {
            this.ensureOperation("read", confirmed);
            const sessionId = stringInput(input.sessionId, "sessionId", {
              maxLength: 64,
            });
            await this.coverage.load();
            const stored = this.coverage.getSession(sessionId);
            if (!stored) {
              throw new PolicyViolation(
                "invalid_request",
                `unknown scope session: ${sessionId}`,
              );
            }
            // Live scope re-verification: the member fingerprint must still
            // match the session's; any completed document whose updated
            // differs is demoted to changed with coverage reset.
            const notebook = await this.assertNotebookAllowed(stored.notebookId);
            const rootContext = stored.rootDocumentId
              ? await this.assertExactDocumentAllowed(
                  stored.rootDocumentId,
                  "rootDocumentId",
                )
              : undefined;
            const members = await this.client.listScopeMembers({
              notebookId: notebook.id,
              parentDocument: rootContext?.document,
            });
            const liveFingerprint = await computeScopeFingerprint(
              {
                notebookId: stored.notebookId,
                rootDocumentId: stored.rootDocumentId,
              },
              members,
            );
            const scopeChanged = liveFingerprint !== stored.scopeFingerprint;
            let session = stored;
            if (scopeChanged && stored.state === "active") session = await this.coverage.close(sessionId, "superseded");
            else if (stored.state === "active") session = await this.coverage.resyncSession(sessionId, members);
            const readyToVerify = !scopeChanged && session.state === "active" &&
              Object.values(session.documents).every(documentComplete);
            if (readyToVerify) {
              const batch = await this.coverage.beginVerification(sessionId, optionalString(input.verificationCursor));
              const observations = await mapWithConcurrency(batch.documentIds, 4, async documentId => {
                try {
                  const context = await this.assertDocumentAllowed(documentId);
                  if (context.document.box !== stored.notebookId) throw new Error("document moved out of session notebook");
                  const exported = await this.readScopeExport(documentId);
                  const contentHash = await computeContentHash(exported.content);
                  this.ensureOperation("read", confirmed);
                  await this.assertDocumentAllowed(documentId);
                  return { documentId, contentHash, contentLength: exported.content.length };
                } catch (error) {
                  return { documentId, error: error instanceof Error ? error.message : String(error),
                    blocked: error instanceof PolicyViolation && ["notebook_denied", "operation_denied"].includes(error.code) };
                }
              });
              this.ensureOperation("read", confirmed);
              await this.assertNotebookAllowed(stored.notebookId);
              // Recheck membership after IO too; never seal a certificate for an obsolete scope.
              const finalRoot = stored.rootDocumentId ? await this.assertExactDocumentAllowed(stored.rootDocumentId) : undefined;
              const finalMembers = await this.client.listScopeMembers({ notebookId: notebook.id, parentDocument: finalRoot?.document });
              const finalFingerprint = await computeScopeFingerprint({ notebookId: notebook.id, rootDocumentId: stored.rootDocumentId }, finalMembers);
              if (finalFingerprint !== stored.scopeFingerprint) {
                session = await this.coverage.close(sessionId, "superseded");
              } else {
                session = await this.coverage.finishVerificationBatch(sessionId, batch.token, observations);
              }
            }
            const counts = scopeCounts(session);
            const documents = input.includeDocuments === true
              ? Object.entries(session.documents)
                  .slice(0, SCOPE_STATUS_DOCUMENTS)
                  .map(([id, document]) => ({
                    documentId: id,
                    path: document.path,
                    updated: document.updated,
                    status: documentComplete(document) ? "complete" : document.status,
                    covered: document.coverage,
                    contentLength: document.contentLength,
                    lastError: document.lastError,
                  }))
              : undefined;
            const remaining = Object.entries(session.documents)
              .filter(([, document]) => !documentComplete(document) && document.status === "pending")
              .map(([id, document]) => ({ documentId: id, path: document.path }))
              .slice(0, SCOPE_NEXT_DOCUMENTS);
            return {
              sessionId,
              scopeChanged: scopeChanged || session.state === "superseded",
              ...(scopeChanged || session.state === "superseded"
                ? { scopeChangedMessage: "scope membership changed; open a new session or re-open the same scope to re-enumerate" }
                : {}),
              complete: !scopeChanged && scopeComplete(session),
              state: session.state,
              nextVerificationCursor: session.verification && !session.verification.verifiedAt ? session.verification.token : null,
              verifiedDocuments: session.verification?.nextIndex ?? 0,
              verifiedStartedAt: session.verification?.startedAt ?? null,
              verifiedAt: session.verification?.verifiedAt ?? null,
              deliveryConfirmed: counts.complete === counts.total,
              persistDegraded: session.persistDegraded === true,
              loadError: this.coverage.loadErrorState(),
              counts,
              remaining,
              documents,
            };
          },
        );
      },
    );
  }

  private async liveAccessibleKnowledgeRegistry(): Promise<KnowledgeRegistry> {
    const registry = await this.knowledgeRegistry.snapshot();
    const allowedNotebookIds = new Set(await this.accessibleNotebookIds());
    const liveDocuments = await this.client.listExactDocumentsByIds([
      ...registry.sources.map((source) => source.documentId),
      ...registry.authorities.map((authority) => authority.documentId),
      ...registry.authorities
        .map((authority) => authority.sourceContainerDocumentId)
        .filter((id): id is string => Boolean(id)),
    ]);
    return refreshAccessibleKnowledgeRegistry(
      registry,
      liveDocuments,
      allowedNotebookIds,
    );
  }

  private registryRequestError(error: unknown): never {
    if (error instanceof KnowledgeRegistryError) {
      throw new PolicyViolation("invalid_request", error.message);
    }
    throw error;
  }

  private ingestPlanRequestError(error: unknown): never {
    if (error instanceof IngestPlanError) {
      throw new PolicyViolation("invalid_request", error.message);
    }
    throw error;
  }

  private async registerKnowledgeSourceTool(): Promise<void> {
    await this.registerTool(
      "register_knowledge_source",
      genericToolConfig(
        "Register a Raw Knowledge Source",
        "Upserts one allowed SiYuan source document in the plugin-private Source Manifest. Stores only source metadata, processing state, hash/URL identity, and authority links; never stores the note body. Governed by update permission.",
        {
          type: "object",
          properties: {
            documentId: {
              type: "string",
              description: "Exact allowed Raw source document ID.",
            },
            sourceId: {
              type: "string",
              description:
                "Optional stable external identifier. Defaults to siyuan:<documentId>.",
            },
            sha256: {
              type: "string",
              description:
                "Optional lowercase SHA-256 for duplicate detection.",
            },
            canonicalUrl: {
              type: "string",
              description:
                "Optional canonical HTTP(S) source URL; fragments are removed.",
            },
            state: {
              type: "string",
              enum: [...SOURCE_STATES],
              description:
                "Processing state. Defaults to registered.",
            },
            authorityDocumentIds: {
              type: "array",
              items: { type: "string" },
              description:
                "Optional complete set of already-registered Wiki authority document IDs linked to this source.",
            },
            operationId: {
              type: "string",
              description:
                "Optional idempotency/workflow correlation identifier.",
            },
            confirmed: confirmedProperty(),
          },
          required: ["documentId"],
          additionalProperties: false,
        },
        false,
      ),
      async (input) => {
        const confirmed = input.confirmed === true;
        const documentId = optionalString(input.documentId);
        return this.runTool(
          "register_knowledge_source",
          false,
          { documentId, confirmed },
          async () => {
            this.ensureOperation("update", confirmed);
            const context = await this.assertExactDocumentAllowed(
              input.documentId,
            );
            const authorityDocumentIds = stringArrayInput(
              input.authorityDocumentIds,
              "authorityDocumentIds",
              256,
              64,
            );
            for (const authorityId of authorityDocumentIds) {
              await this.assertExactDocumentAllowed(
                authorityId,
                "authorityDocumentIds[]",
              );
            }
            const liveRegistry =
              await this.liveAccessibleKnowledgeRegistry();
            const accessibleDocumentIds = [
              context.document.id,
              ...authorityDocumentIds,
              ...liveRegistry.sources.map((source) => source.documentId),
              ...liveRegistry.authorities.map(
                (authority) => authority.documentId,
              ),
            ];
            try {
              return await this.knowledgeRegistry.registerSource({
                sourceId: sourceIdInput(
                  input.sourceId,
                  context.document.id,
                ),
                documentId: context.document.id,
                notebookId: context.document.box,
                title: context.document.content,
                hPath: context.document.hpath,
                sha256: optionalSha256(input.sha256),
                canonicalUrl: optionalCanonicalUrl(input.canonicalUrl),
                state:
                  input.state === undefined
                    ? "registered"
                    : (enumInput(
                        input.state,
                        "state",
                        SOURCE_STATES,
                      ) as SourceState),
                authorityDocumentIds:
                  input.authorityDocumentIds === undefined
                    ? undefined
                    : authorityDocumentIds,
                operationId:
                  input.operationId === undefined
                    ? undefined
                    : stringInput(input.operationId, "operationId", {
                        maxLength: 128,
                      }).trim(),
                accessibleDocumentIds,
              });
            } catch (error) {
              return this.registryRequestError(error);
            }
          },
        );
      },
    );
  }

  private async registerWikiAuthorityTool(): Promise<void> {
    await this.registerTool(
      "register_wiki_authority",
      genericToolConfig(
        "Register a Wiki Authority Page",
        "Upserts one allowed SiYuan Wiki page in the plugin-private Authority Registry and maintains bidirectional links to registered sources. It does not generate or edit Wiki content. Governed by update permission.",
        {
          type: "object",
          properties: {
            documentId: {
              type: "string",
              description: "Exact allowed Wiki document ID.",
            },
            aliases: {
              type: "array",
              items: { type: "string" },
              description:
                "Optional retrieval aliases. Re-registration replaces the alias set.",
            },
            pageType: {
              type: "string",
              enum: [...WIKI_PAGE_TYPES],
            },
            knowledgeRole: {
              type: "string",
              enum: [...KNOWLEDGE_ROLES],
            },
            sourceContainerDocumentId: {
              type: "string",
              description:
                "Optional exact A-raw/source-container document ID in the same notebook.",
            },
            sourceIds: {
              type: "array",
              items: { type: "string" },
              description:
                "Optional complete set of registered source IDs linked to this authority page.",
            },
            confirmed: confirmedProperty(),
          },
          required: ["documentId", "pageType", "knowledgeRole"],
          additionalProperties: false,
        },
        false,
      ),
      async (input) => {
        const confirmed = input.confirmed === true;
        const documentId = optionalString(input.documentId);
        return this.runTool(
          "register_wiki_authority",
          false,
          { documentId, confirmed },
          async () => {
            this.ensureOperation("update", confirmed);
            const context = await this.assertExactDocumentAllowed(
              input.documentId,
            );
            let sourceContainerDocumentId: string | undefined;
            if (input.sourceContainerDocumentId !== undefined) {
              const sourceContainer =
                await this.assertExactDocumentAllowed(
                  input.sourceContainerDocumentId,
                  "sourceContainerDocumentId",
                );
              if (
                sourceContainer.document.box !== context.document.box
              ) {
                throw new PolicyViolation(
                  "invalid_request",
                  "sourceContainerDocumentId must be in the same notebook as the authority page",
                );
              }
              if (
                sourceContainer.document.id === context.document.id
              ) {
                throw new PolicyViolation(
                  "invalid_request",
                  "sourceContainerDocumentId must be different from the authority document",
                );
              }
              sourceContainerDocumentId = sourceContainer.document.id;
            }
            const liveRegistry =
              await this.liveAccessibleKnowledgeRegistry();
            const accessibleDocumentIds = [
              context.document.id,
              ...(sourceContainerDocumentId
                ? [sourceContainerDocumentId]
                : []),
              ...liveRegistry.sources.map((source) => source.documentId),
              ...liveRegistry.authorities.map(
                (authority) => authority.documentId,
              ),
            ];
            try {
              return await this.knowledgeRegistry.registerAuthority({
                documentId: context.document.id,
                notebookId: context.document.box,
                title: context.document.content,
                hPath: context.document.hpath,
                aliases: stringArrayInput(
                  input.aliases,
                  "aliases",
                  32,
                  128,
                ),
                pageType: enumInput(
                  input.pageType,
                  "pageType",
                  WIKI_PAGE_TYPES,
                ) as WikiPageType,
                knowledgeRole: enumInput(
                  input.knowledgeRole,
                  "knowledgeRole",
                  KNOWLEDGE_ROLES,
                ) as KnowledgeRole,
                sourceContainerDocumentId,
                sourceIds:
                  input.sourceIds === undefined
                    ? undefined
                    : stringArrayInput(
                        input.sourceIds,
                        "sourceIds",
                        1024,
                        128,
                      ).map((item) => sourceIdInput(item, "unused")),
                accessibleDocumentIds,
              });
            } catch (error) {
              return this.registryRequestError(error);
            }
          },
        );
      },
    );
  }

  private async registerKnowledgeStatusTool(): Promise<void> {
    await this.registerTool(
      "knowledge_status",
      genericToolConfig(
        "Get Knowledge Registry Status",
        "Returns compact Source Manifest and Authority Registry counts for the active access boundary: source states, page types, linkage coverage, and last update. Never reads note bodies or exposes the global registry revision.",
        {
          type: "object",
          properties: {
            notebookId: {
              type: "string",
              description: "Optional allowed notebook filter.",
            },
            confirmed: confirmedProperty(),
          },
          additionalProperties: false,
        },
        true,
      ),
      async (input) => {
        const confirmed = input.confirmed === true;
        const notebookId = optionalString(input.notebookId);
        return this.runTool(
          "knowledge_status",
          true,
          { notebookId, confirmed },
          async () => {
            this.ensureOperation("read", confirmed);
            if (notebookId) {
              await this.assertNotebookAllowed(notebookId);
            }
            return summarizeKnowledgeRegistry(
              await this.liveAccessibleKnowledgeRegistry(),
              await this.accessibleNotebookIds(),
              notebookId,
            );
          },
        );
      },
    );
  }

  private async registerFindWikiCandidatesTool(): Promise<void> {
    await this.registerTool(
      "find_wiki_candidates",
      genericToolConfig(
        "Find Registered Wiki Candidates",
        "Performs deterministic, low-context lookup over registered Wiki titles, aliases, types, and source links. It never searches or returns note bodies; empty results explicitly recommend search_notes as fallback.",
        {
          type: "object",
          properties: {
            query: {
              type: "string",
              description:
                "Optional title, alias, or topic query. Required unless sourceId is supplied.",
            },
            sourceId: {
              type: "string",
              description:
                "Optional registered source ID for direct source-to-authority lookup.",
            },
            notebookId: {
              type: "string",
              description: "Optional allowed notebook filter.",
            },
            pageTypes: {
              type: "array",
              items: { type: "string", enum: [...WIKI_PAGE_TYPES] },
            },
            limit: {
              type: "number",
              description: "Maximum candidates, 1-20. Default 5.",
            },
            confirmed: confirmedProperty(),
          },
          additionalProperties: false,
        },
        true,
      ),
      async (input) => {
        const confirmed = input.confirmed === true;
        const notebookId = optionalString(input.notebookId);
        return this.runTool(
          "find_wiki_candidates",
          true,
          { notebookId, confirmed },
          async () => {
            this.ensureOperation("read", confirmed);
            if (notebookId) {
              await this.assertNotebookAllowed(notebookId);
            }
            const query = optionalString(input.query);
            const sourceId = optionalString(input.sourceId);
            if (!query && !sourceId) {
              throw new PolicyViolation(
                "invalid_request",
                "query or sourceId is required",
              );
            }
            if (query && query.length > 256) {
              throw new PolicyViolation(
                "invalid_request",
                "query must not exceed 256 characters",
              );
            }
            const pageTypes = stringArrayInput(
              input.pageTypes,
              "pageTypes",
              WIKI_PAGE_TYPES.length,
              64,
            ).map(
              (item) =>
                enumInput(
                  item,
                  "pageTypes[]",
                  WIKI_PAGE_TYPES,
                ) as WikiPageType,
            );
            return findWikiCandidates(
              await this.liveAccessibleKnowledgeRegistry(),
              {
                query,
                sourceId: sourceId
                  ? sourceIdInput(sourceId, "unused")
                  : undefined,
                notebookId,
                pageTypes:
                  input.pageTypes === undefined ? undefined : pageTypes,
                limit: boundedInteger(input.limit, 5, 1, 20),
                allowedNotebookIds: await this.accessibleNotebookIds(),
              },
            );
          },
        );
      },
    );
  }

  private async registerListWikiTemplatesTool(): Promise<void> {
    await this.registerTool(
      "list_wiki_templates",
      genericToolConfig(
        "List Deterministic Wiki Templates",
        "Returns the versioned Wiki template catalog for one locale: page types, creation gates, purposes, metadata enums, and ordered required headings. It reads no note body and performs no write.",
        {
          type: "object",
          properties: {
            locale: {
              type: "string",
              enum: [...WIKI_TEMPLATE_LOCALES],
              description: "Template locale. Defaults to zh-CN.",
            },
            confirmed: confirmedProperty(),
          },
          additionalProperties: false,
        },
        true,
      ),
      async (input) => {
        const confirmed = input.confirmed === true;
        return this.runTool(
          "list_wiki_templates",
          true,
          { confirmed },
          async () => {
            this.ensureOperation("read", confirmed);
            const locale =
              input.locale === undefined
                ? undefined
                : (enumInput(
                    input.locale,
                    "locale",
                    WIKI_TEMPLATE_LOCALES,
                  ) as WikiTemplateLocale);
            return listWikiTemplates(locale);
          },
        );
      },
    );
  }

  private async registerRenderWikiTemplateTool(): Promise<void> {
    await this.registerTool(
      "render_wiki_template",
      genericToolConfig(
        "Render a Wiki Template Preview",
        "Renders a deterministic Markdown draft with metadata and ordered headings. The result is previewOnly/writeExecuted=false and never creates or updates a SiYuan note.",
        {
          type: "object",
          properties: {
            pageType: {
              type: "string",
              enum: [...WIKI_PAGE_TYPES],
            },
            title: { type: "string", maxLength: 256 },
            locale: {
              type: "string",
              enum: [...WIKI_TEMPLATE_LOCALES],
            },
            knowledgeRole: {
              type: "string",
              enum: [...KNOWLEDGE_ROLES],
            },
            aliases: {
              type: "array",
              maxItems: 32,
              items: { type: "string", maxLength: 256 },
            },
            canonicalDocumentId: {
              type: "string",
              description:
                "Optional exact SiYuan ID of the canonical page when it already exists.",
            },
            authorityDocumentId: {
              type: "string",
              description:
                "Optional exact authority-page ID, especially for a source summary.",
            },
            sourceContainerDocumentId: {
              type: "string",
              description: "Optional exact A-raw/source-container document ID.",
            },
            sourceIds: {
              type: "array",
              maxItems: 1024,
              items: { type: "string", maxLength: 128 },
            },
            status: { type: "string", enum: [...WIKI_STATUSES] },
            evidenceStatus: {
              type: "string",
              enum: [...WIKI_EVIDENCE_STATUSES],
            },
            reviewedAt: {
              type: "string",
              maxLength: 64,
              description: "Optional ISO date or timestamp.",
            },
            includeMetadata: {
              type: "boolean",
              description: "Defaults to true.",
            },
            confirmed: confirmedProperty(),
          },
          required: ["pageType", "title", "knowledgeRole"],
          additionalProperties: false,
        },
        true,
      ),
      async (input) => {
        const confirmed = input.confirmed === true;
        return this.runTool(
          "render_wiki_template",
          true,
          { confirmed, preview: true },
          async () => {
            this.ensureOperation("read", confirmed);
            const exactOptionalId = (value: unknown, label: string) => {
              const id = optionalString(value);
              return id ? assertSiyuanId(id, label) : undefined;
            };
            return renderWikiTemplate({
              pageType: enumInput(
                input.pageType,
                "pageType",
                WIKI_PAGE_TYPES,
              ) as WikiPageType,
              title: stringInput(input.title, "title", {
                maxLength: 256,
              }),
              locale:
                input.locale === undefined
                  ? undefined
                  : (enumInput(
                      input.locale,
                      "locale",
                      WIKI_TEMPLATE_LOCALES,
                    ) as WikiTemplateLocale),
              knowledgeRole: enumInput(
                input.knowledgeRole,
                "knowledgeRole",
                KNOWLEDGE_ROLES,
              ) as KnowledgeRole,
              aliases: stringArrayInput(input.aliases, "aliases", 32, 256),
              canonicalDocumentId: exactOptionalId(
                input.canonicalDocumentId,
                "canonicalDocumentId",
              ),
              authorityDocumentId: exactOptionalId(
                input.authorityDocumentId,
                "authorityDocumentId",
              ),
              sourceContainerDocumentId: exactOptionalId(
                input.sourceContainerDocumentId,
                "sourceContainerDocumentId",
              ),
              sourceIds: stringArrayInput(
                input.sourceIds,
                "sourceIds",
                1024,
                128,
              ).map((item) => sourceIdInput(item, "unused")),
              status:
                input.status === undefined
                  ? undefined
                  : (enumInput(
                      input.status,
                      "status",
                      WIKI_STATUSES,
                    ) as WikiStatus),
              evidenceStatus:
                input.evidenceStatus === undefined
                  ? undefined
                  : (enumInput(
                      input.evidenceStatus,
                      "evidenceStatus",
                      WIKI_EVIDENCE_STATUSES,
                    ) as WikiEvidenceStatus),
              reviewedAt: optionalIsoDate(input.reviewedAt),
              includeMetadata: input.includeMetadata !== false,
            });
          },
        );
      },
    );
  }

  private async registerValidateWikiTemplateTool(): Promise<void> {
    await this.registerTool(
      "validate_wiki_template",
      genericToolConfig(
        "Validate a Wiki Template Draft",
        "Checks a Markdown draft against one deterministic Wiki template: H1, required H2 order/uniqueness, optional title, and metadata enums. It returns issues only and never writes a note.",
        {
          type: "object",
          properties: {
            pageType: { type: "string", enum: [...WIKI_PAGE_TYPES] },
            markdown: {
              type: "string",
              maxLength: MAX_MARKDOWN_LENGTH,
            },
            locale: {
              type: "string",
              enum: [...WIKI_TEMPLATE_LOCALES],
            },
            expectedTitle: { type: "string", maxLength: 256 },
            expectedKnowledgeRole: {
              type: "string",
              enum: [...KNOWLEDGE_ROLES],
            },
            requireMetadata: {
              type: "boolean",
              description: "Defaults to true.",
            },
            allowAdditionalHeadings: {
              type: "boolean",
              description:
                "Defaults to false; extra H2 headings are warnings, not errors.",
            },
            confirmed: confirmedProperty(),
          },
          required: ["pageType", "markdown"],
          additionalProperties: false,
        },
        true,
      ),
      async (input) => {
        const confirmed = input.confirmed === true;
        const markdown = stringInput(input.markdown, "markdown", {
          maxLength: MAX_MARKDOWN_LENGTH,
        });
        return this.runTool(
          "validate_wiki_template",
          true,
          { confirmed, contentLength: markdown.length, preview: true },
          async () => {
            this.ensureOperation("read", confirmed);
            return validateWikiTemplate({
              pageType: enumInput(
                input.pageType,
                "pageType",
                WIKI_PAGE_TYPES,
              ) as WikiPageType,
              markdown,
              locale:
                input.locale === undefined
                  ? undefined
                  : (enumInput(
                      input.locale,
                      "locale",
                      WIKI_TEMPLATE_LOCALES,
                    ) as WikiTemplateLocale),
              expectedTitle:
                input.expectedTitle === undefined
                  ? undefined
                  : stringInput(input.expectedTitle, "expectedTitle", {
                      maxLength: 256,
                    }),
              expectedKnowledgeRole:
                input.expectedKnowledgeRole === undefined
                  ? undefined
                  : (enumInput(
                      input.expectedKnowledgeRole,
                      "expectedKnowledgeRole",
                      KNOWLEDGE_ROLES,
                    ) as KnowledgeRole),
              requireMetadata: input.requireMetadata !== false,
              allowAdditionalHeadings:
                input.allowAdditionalHeadings === true,
            });
          },
        );
      },
    );
  }

  private async registerValidatePdfConversionTool(): Promise<void> {
    await this.registerTool(
      "validate_pdf_conversion",
      genericToolConfig(
        "Validate Externally Converted PDF Markdown",
        "Read-only validation of Markdown produced outside the plugin. It never opens a local file, launches a converter, installs dependencies, uploads an asset, or writes a note.",
        {
          type: "object",
          properties: {
            converter: { type: "string", enum: [...PDF_CONVERTERS] },
            converterVersion: { type: "string", maxLength: 128 },
            markdown: { type: "string", maxLength: MAX_MARKDOWN_LENGTH },
            profile: { type: "string", enum: [...PDF_TEXT_PROFILES] },
            sourceSha256: { type: "string" },
            minimumBoldSpans: { type: "number", minimum: 0, maximum: 100000 },
            minimumExternalLinks: { type: "number", minimum: 0, maximum: 100000 },
            minimumTables: { type: "number", minimum: 0, maximum: 100000 },
            minimumCodeBlocks: { type: "number", minimum: 0, maximum: 100000 },
            confirmed: confirmedProperty(),
          },
          required: ["converter", "markdown"],
          additionalProperties: false,
        },
        true,
      ),
      async (input) => {
        const confirmed = input.confirmed === true;
        const markdown = stringInput(input.markdown, "markdown", { maxLength: MAX_MARKDOWN_LENGTH });
        return this.runTool("validate_pdf_conversion", true, { confirmed, contentLength: markdown.length, preview: true }, async () => {
          this.ensureOperation("read", confirmed);
          return validatePdfConversion({
            converter: enumInput(input.converter, "converter", PDF_CONVERTERS) as PdfConverter,
            converterVersion: input.converterVersion === undefined ? undefined : stringInput(input.converterVersion, "converterVersion", { maxLength: 128 }).trim(),
            markdown,
            profile: input.profile === undefined ? undefined : enumInput(input.profile, "profile", PDF_TEXT_PROFILES) as PdfTextProfile,
            sourceSha256: optionalSha256(input.sourceSha256),
            minimumBoldSpans: optionalBoundedInteger(input.minimumBoldSpans, "minimumBoldSpans", 0, 100_000),
            minimumExternalLinks: optionalBoundedInteger(input.minimumExternalLinks, "minimumExternalLinks", 0, 100_000),
            minimumTables: optionalBoundedInteger(input.minimumTables, "minimumTables", 0, 100_000),
            minimumCodeBlocks: optionalBoundedInteger(input.minimumCodeBlocks, "minimumCodeBlocks", 0, 100_000),
          });
        });
      },
    );
  }

  private async registerPlanSourceIngestTool(): Promise<void> {
    await this.registerTool(
      "plan_source_ingest",
      genericToolConfig(
        "Plan One Raw Source Ingest",
        "Builds a deterministic, read-only state and ordered workflow for one exact Raw document using the Source Manifest, Authority Registry, bounded discovery evidence, and Wiki templates. It never reads source/authority bodies, never calls a write API, and never authorizes the mutations listed in the plan.",
        {
          type: "object",
          properties: {
            sourceDocumentId: {
              type: "string",
              description: "Exact allowed immutable Raw document ID.",
            },
            sourceId: {
              type: "string",
              description:
                "Stable source identifier. Defaults to siyuan:<sourceDocumentId>.",
            },
            sha256: {
              type: "string",
              description: "Optional grounded 64-character SHA-256 digest.",
            },
            canonicalUrl: {
              type: "string",
              description:
                "Optional grounded canonical HTTP(S) URL without credentials.",
            },
            query: {
              type: "string",
              maxLength: 256,
              description:
                "Focused existing-Wiki title or alias query. Defaults to proposedWikiTitle or the Raw title.",
            },
            targetNotebookId: {
              type: "string",
              description:
                "Allowed notebook in which to find or eventually create the Wiki authority.",
            },
            selectedAuthorityDocumentId: {
              type: "string",
              description:
                "Optional exact allowed existing Wiki page selected after semantic review; it may be unregistered.",
            },
            proposedWikiTitle: {
              type: "string",
              maxLength: 256,
              description:
                "Required only for create_new after the creation gate passes.",
            },
            pageType: { type: "string", enum: [...WIKI_PAGE_TYPES] },
            knowledgeRole: {
              type: "string",
              enum: [...KNOWLEDGE_ROLES],
            },
            locale: {
              type: "string",
              enum: [...WIKI_TEMPLATE_LOCALES],
            },
            targetParentPath: {
              type: "string",
              maxLength: 2048,
              description:
                "Optional proposed human parent path for a future create; not resolved or written by this tool.",
            },
            discoveryState: {
              type: "string",
              enum: [...INGEST_DISCOVERY_STATES],
              description:
                "registry_only until focused search and bounded tree fallback have found no authority; use bounded_search_no_match only after that evidence exists.",
            },
            creationGateDecision: {
              type: "string",
              enum: [...CREATION_GATE_DECISIONS],
              description:
                "Semantic classification decision owned by the caller. The plugin never infers that the gate passed.",
            },
            candidateLimit: {
              type: "number",
              description: "Maximum registered candidates, 1-20. Default 5.",
            },
            confirmed: confirmedProperty(),
          },
          required: ["sourceDocumentId", "targetNotebookId"],
          additionalProperties: false,
        },
        true,
      ),
      async (input) => {
        const confirmed = input.confirmed === true;
        const sourceDocumentId = optionalString(input.sourceDocumentId);
        const targetNotebookId = optionalString(input.targetNotebookId);
        return this.runTool(
          "plan_source_ingest",
          true,
          {
            documentId: sourceDocumentId,
            targetNotebookId,
            confirmed,
            preview: true,
          },
          async () => {
            this.ensureOperation("read", confirmed);
            const sourceContext = await this.assertExactDocumentAllowed(
              input.sourceDocumentId,
              "sourceDocumentId",
            );
            const targetNotebook = await this.assertNotebookAllowed(
              input.targetNotebookId,
            );
            let selectedAuthority;
            if (input.selectedAuthorityDocumentId !== undefined) {
              const context = await this.assertExactDocumentAllowed(
                input.selectedAuthorityDocumentId,
                "selectedAuthorityDocumentId",
              );
              selectedAuthority = {
                documentId: context.document.id,
                notebookId: context.document.box,
                title: context.document.content,
                hPath: context.document.hpath,
              };
            }
            const registry = await this.liveAccessibleKnowledgeRegistry();
            const registeredSource = registry.sources.find(
              (source) => source.documentId === sourceContext.document.id,
            );
            const registeredAuthority = selectedAuthority
              ? registry.authorities.find(
                  (authority) =>
                    authority.documentId === selectedAuthority.documentId,
                )
              : undefined;
            try {
              return planSourceIngest({
                registry,
                allowedNotebookIds: await this.accessibleNotebookIds(),
                source: {
                  documentId: sourceContext.document.id,
                  notebookId: sourceContext.document.box,
                  title: sourceContext.document.content,
                  hPath: sourceContext.document.hpath,
                },
                sourceId: sourceIdInput(
                  input.sourceId ?? registeredSource?.sourceId,
                  sourceContext.document.id,
                ),
                sha256: optionalSha256(input.sha256),
                canonicalUrl: optionalCanonicalUrl(input.canonicalUrl),
                query:
                  input.query === undefined
                    ? undefined
                    : stringInput(input.query, "query", {
                        maxLength: 256,
                      }).trim(),
                targetNotebookId: targetNotebook.id,
                selectedAuthority: selectedAuthority
                  ? {
                      ...selectedAuthority,
                      registeredAuthority,
                    }
                  : undefined,
                proposedWikiTitle:
                  input.proposedWikiTitle === undefined
                    ? undefined
                    : documentTitleInput(input.proposedWikiTitle),
                pageType:
                  input.pageType === undefined
                    ? undefined
                    : (enumInput(
                        input.pageType,
                        "pageType",
                        WIKI_PAGE_TYPES,
                      ) as WikiPageType),
                knowledgeRole:
                  input.knowledgeRole === undefined
                    ? undefined
                    : (enumInput(
                        input.knowledgeRole,
                        "knowledgeRole",
                        KNOWLEDGE_ROLES,
                      ) as KnowledgeRole),
                locale:
                  input.locale === undefined
                    ? undefined
                    : (enumInput(
                        input.locale,
                        "locale",
                        WIKI_TEMPLATE_LOCALES,
                      ) as WikiTemplateLocale),
                targetParentPath:
                  input.targetParentPath === undefined
                    ? undefined
                    : stringInput(
                        input.targetParentPath,
                        "targetParentPath",
                        { allowEmpty: true, maxLength: 2048 },
                      ).trim(),
                discoveryState:
                  input.discoveryState === undefined
                    ? undefined
                    : (enumInput(
                        input.discoveryState,
                        "discoveryState",
                        INGEST_DISCOVERY_STATES,
                      ) as IngestDiscoveryState),
                creationGateDecision:
                  input.creationGateDecision === undefined
                    ? undefined
                    : (enumInput(
                        input.creationGateDecision,
                        "creationGateDecision",
                        CREATION_GATE_DECISIONS,
                      ) as CreationGateDecision),
                candidateLimit: boundedInteger(
                  input.candidateLimit,
                  5,
                  1,
                  20,
                ),
              });
            } catch (error) {
              return this.ingestPlanRequestError(error);
            }
          },
        );
      },
    );
  }

  /** Only top-level leaf paragraphs in one document. The snapshot covers
   * identities, order, source, anchor, reference impact and current policy. */
  private async changeBlockStructure(action:"move"|"delete",input:Record<string,unknown>) {
    const confirmed = input.confirmed === true;
    const preview = input.previewToken === undefined;
    const kind = action === "move" ? "block_move" : "block_delete";
    return this.runTool(`edit_block.${action}`,false,{confirmed,preview},async () => {
      const check = () => {
        this.ensureOperation("read",confirmed);
        for (const op of ["update",action] as const) {
          if (preview) this.ensureOperationCanPreview(op);
          else this.ensureOperation(op,confirmed);
        }
      };
      check();
      if (input.markdown !== undefined || input.expectedContent !== undefined || input.validateOnly !== undefined ||
          (action === "delete" && input.previousBlockId !== undefined)) {
        throw new PolicyViolation("invalid_request","Use only exact IDs and an expected hash for block structure changes");
      }
      if (!preview && !confirmed) throw new PolicyViolation("confirmation_required","Approve the exact preview before execution");
      const policy = this.policy;
      const id = assertSiyuanId(input.blockId,"blockId");
      const previousID = action === "move" ? assertSiyuanId(input.previousBlockId,"previousBlockId") : undefined;
      const expected = optionalSha256(input.expectedHash);
      if (!expected || previousID === id) throw new PolicyViolation("invalid_request","Supply a source hash and a distinct anchor for moves");
      const context = await this.assertDocumentAllowed(id);
      const doc = context.document;
      const order = async () => {
        const rows = await this.client.post<Array<{id:string}>>("/api/block/getChildBlocks",{id:doc.id});
        return rows.map(b=>assertSiyuanId(b.id,"childId"));
      };
      const ids = previousID ? [id,previousID] : [id];
      const [sequence, rows, original, refs] = await Promise.all([
        order(), localRows(this.client,doc,ids), blockOriginals(this.client,ids), this.client.listReferencingBlocks(id),
      ]);
      if (rows.some(row=>row.type !== "p" || row.parent_id !== doc.id || !sequence.includes(row.id)) ||
          sequence.length < 2 || sequence.length > policy.safety.blockEdit.maxBlocks) {
        throw new PolicyViolation("invalid_request","Only top-level paragraphs in a single bounded document are eligible; keep at least one block");
      }
      if (refs.dbTruncated || (refs.referencing.length && (action === "delete" || policy.safety.referenceProtection === "deny"))) {
        throw new PolicyViolation("operation_denied","Reference protection prevents this change");
      }
      if (await computeContentHash(original[0]!) !== expected) throw new PolicyViolation("state_changed","Source paragraph changed");
      const desired = sequence.filter(x=>x!==id);
      if (previousID) desired.splice(desired.indexOf(previousID)+1,0,id);
      if (desired.join() === sequence.join()) throw new PolicyViolation("invalid_request","Paragraph is already in that position");
      const fingerprint = await computeContentHash(JSON.stringify({
        policy:await computePolicyFingerprint(policy),doc:snapshotDocument(doc),ids,sequence,original,refs,
      }));
      const current = (await this.assertDocumentAllowed(id)).document;
      check();
      if (policy !== this.policy || current.id !== doc.id || current.box !== doc.box || current.path !== doc.path) {
        throw new PolicyViolation("state_changed","Document or policy changed");
      }
      if (preview) {
        const pending = this.saveStructurePreview<BlockStructurePreview>({kind,fingerprint});
        return {action,documentId:doc.id,blockId:id,previousBlockId:previousID,writeExecuted:false,
          referencingCount:refs.referencing.length,previewToken:pending.token,expiresAt:pending.expiresAt,confirmationRequired:true};
      }
      const pending = this.consumeStructurePreview<BlockStructurePreview>(input.previewToken,kind);
      if (pending.fingerprint !== fingerprint) throw new PolicyViolation("state_changed","Preview expired or inputs changed");
      try {
        if (previousID) await this.client.post("/api/block/moveBlock",{id,parentID:doc.id,previousID});
        else await this.client.post("/api/block/deleteBlock",{id});
        if ((await order()).join() !== desired.join() ||
            (previousID && !movedParagraphMatches(original[0]!, (await blockOriginals(this.client,[id]))[0]!, id))) {
          throw new PolicyViolation("verification_failed","Block order or content did not verify; do not auto-retry");
        }
      } catch (error) {
        if (error instanceof PolicyViolation) throw error;
        throw new PolicyViolation("outcome_unknown","Inspect paragraph placement; do not auto-retry");
      }
      return {action,documentId:doc.id,blockId:id,writeExecuted:true,verified:true};
    });
  }

  private async registerEditBlockTool(): Promise<void> {
    await this.registerTool(
      "edit_block",
      genericToolConfig(
        "Edit Block (Exact ID + Expected State + Safe Write Transaction)",
        "Update needs markdown and expected state. validateOnly previews updates. Move after previousBlockId or delete only top-level paragraphs. Use expectedHash, preview without previewToken, then execute the exact approved change with previewToken and confirmed. Referenced paragraphs cannot be deleted.",
        {
          type: "object",
          properties: {
            action: {type:"string",enum:TOOL_ACTIONS.edit_block},
            previousBlockId: {type:"string"},
            previewToken: {type:"string"},
            blockId: {
              type: "string",
              description: "Exact SiYuan block ID to edit.",
            },
            markdown: {
              type: "string",
              description: "Replacement Markdown/kramdown for the block.",
            },
            expectedContent: {
              type: "string",
              description:
                "Expected current block content (or kramdown). Required when expectedHash is omitted and requireExpectedState is true.",
            },
            expectedHash: {
              type: "string",
              description:
                "Optional SHA-256 hex of the current block content. Alternative to expectedContent.",
            },
            validateOnly: {
              type: "boolean",
              description:
                "When true, run full expected-state and reference validation then return mode=validated without calling any write API (even if confirmed=true). Default false.",
            },
            confirmed: confirmedProperty(),
          },
          required: ["blockId"],
          additionalProperties: false,
        },
        false,
      ),
      async (input) => {
        if (input.action === "move" || input.action === "delete") return this.changeBlockStructure(input.action,input);
        const confirmed = input.confirmed === true;
        const validateOnly = input.validateOnly === true;
        const blockId =
          typeof input.blockId === "string" ? input.blockId : undefined;
        const markdown =
          typeof input.markdown === "string" ? input.markdown : undefined;
        return this.runTool(
          "edit_block",
          false,
          {
            documentId: blockId,
            confirmed,
            contentLength: markdown?.length,
            // Metadata-only: AuditEntry.preview is boolean — mark validateOnly runs.
            // Never log bodies, hashes, refs, or tokens.
            preview: validateOnly,
          },
          async () => {
            // Policy-deny priority: fail before assertDocumentAllowed or any
            // existence/access read (getBlockKramdown, list refs, etc.).
            if (this.policy.operations.update === "deny") {
              this.ensureOperation("update", confirmed);
            }
            if ((input.action !== undefined && input.action !== "update") ||
                input.previousBlockId !== undefined || input.previewToken !== undefined) {
              throw new PolicyViolation("invalid_request","Select a supported block action");
            }
            const content = stringInput(input.markdown, "markdown", {
              allowEmpty: true,
              maxLength: MAX_MARKDOWN_LENGTH,
            });
            const targetId = stringInput(input.blockId, "blockId");
            // Resolve access boundary only after deny is cleared.
            const context = await this.assertDocumentAllowed(targetId);
            try {
              return await performEditBlock(
                {
                  blockId: targetId,
                  markdown: content,
                  expectedContent:
                    typeof input.expectedContent === "string"
                      ? input.expectedContent
                      : undefined,
                  expectedHash:
                    typeof input.expectedHash === "string"
                      ? input.expectedHash
                      : undefined,
                  confirmed,
                  validateOnly,
                },
                {
                  requestedId: context.requested.id,
                  documentId: context.document.id,
                  notebookId: context.document.box,
                  updated: context.requested.updated,
                },
                {
                  operations: { update: this.policy.operations.update },
                  safety: {
                    blockEdit: this.policy.safety.blockEdit,
                    referenceProtection:
                      this.policy.safety.referenceProtection,
                  },
                  access: {
                    isNotebookAllowed: (notebookId: string) =>
                      isNotebookAllowed(notebookId, this.policy),
                  },
                },
                {
                  getBlockKramdown: (id) => this.client.getBlockKramdown(id),
                  listReferencingBlocks: async (id) =>
                    this.client.listReferencingBlocks(id),
                  updateBlockMarkdown: (id, md) =>
                    this.client.updateBlockMarkdown(id, md),
                },
              );
            } catch (error) {
              if (error instanceof EditBlockError) {
                throw new PolicyViolation(error.code, error.message);
              }
              throw error;
            }
          },
        );
      },
    );
  }

  private async assertNoNameCollision(
    notebookId: string,
    targetHPath: string,
    sourceDocumentId: string,
  ): Promise<void> {
    const collision = await this.client.findDocumentByHPath(
      notebookId,
      targetHPath,
      sourceDocumentId,
    );
    if (collision) {
      throw new PolicyViolation(
        "name_conflict",
        "A different document already uses the target human-readable path",
      );
    }
  }

  private async waitForStructureState(
    documentId: string,
    predicate: (document: BlockRecord) => boolean,
    options: { newlyCreated?: boolean } = {},
  ): Promise<BlockRecord> {
    const started = Date.now();
    const deadline = started + STRUCTURE_VERIFY_TIMEOUT_MS;
    let attempts = 0;
    while (
      attempts < STRUCTURE_VERIFY_ATTEMPTS &&
      Date.now() < deadline
    ) {
      attempts += 1;
      let timeout: ReturnType<typeof setTimeout> | undefined;
      let latest: BlockRecord | undefined;
      try {
        // A successful create can precede the first index row. Only an empty
        // selection is transient. Never repeat the write or swallow IO errors.
        latest = await Promise.race([
          options.newlyCreated
            ? this.client.listExactDocumentsByIds([documentId]).then(rows => rows[0])
            : this.client.getDocumentContext(documentId).then(context => context.document),
          new Promise<never>((_resolve, reject) => {
            timeout = setTimeout(
              () => reject(new Error("Structural readback deadline exceeded")),
              Math.max(0, Math.min(STRUCTURE_VERIFY_TIMEOUT_MS, deadline - Date.now())),
            );
          }),
        ]);
        if (Date.now() > deadline) {
          throw new Error("Structural readback deadline exceeded");
        }
      } catch (error) {
        throw new PolicyViolation(
          "outcome_unknown",
          `SiYuan accepted the operation but readback failed (documentId=${documentId}, attempts=${attempts}, elapsedMs=${Math.max(0, Date.now() - started)}); do not auto-retry; read back the target first: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
      } finally {
        if (timeout !== undefined) clearTimeout(timeout);
      }
      if (latest && predicate(latest)) {
        return latest;
      }
      const remaining = deadline - Date.now();
      if (attempts >= STRUCTURE_VERIFY_ATTEMPTS || remaining <= 0) break;
      await delay(Math.min(STRUCTURE_VERIFY_DELAY_MS, remaining));
    }
    throw new PolicyViolation(
      "verification_failed",
      `SiYuan accepted the operation but the expected document state could not be verified (documentId=${documentId}, attempts=${attempts}, elapsedMs=${Math.max(0, Date.now() - started)}); do not auto-retry; read back the target first`,
    );
  }

  // Tag only the exact document named in the request. Descendants may have
  // moved with a folder without having been reviewed individually.
  private async planStructureTagging(documentId: string, input: unknown) {
    const policy = clonePolicy(this.policy);
    const request = parseTaggingRequest(input);
    const initial = planTags(policy, "batchOrganize", request);
    const state = initial.action === "skip" ? undefined : await this.tagState(documentId);
    const plan = state
      ? planTags(policy, "batchOrganize", request, state.tags, state.alreadyTagged)
      : initial;
    const updateDecision = plan.action === "apply" ? policy.operations.update : undefined;
    if (updateDecision === "deny") {
      throw new PolicyViolation("operation_denied",
        "Tagging requires update permission. Preview with tagging.decision='skip' to change only the structure.");
    }
    const fingerprint = await digest({
      documentId, policy, request, plan,
      existing: state?.attrs.tags ?? "", once: state?.alreadyTagged,
    });
    if (JSON.stringify(policy) !== JSON.stringify(this.policy)) {
      throw new PolicyViolation("state_changed", "Policy changed during tag planning. Request a new preview.");
    }
    return { tagging: { plan, updateDecision, fingerprint }, state };
  }

  private async checkStructureTagging(
    preview: RenamePreview | MovePreview,
    input: unknown,
    confirmed: boolean,
  ) {
    const { tagging, state } = await this.planStructureTagging(preview.source.documentId, input);
    if (tagging.fingerprint !== preview.tagging.fingerprint) {
      throw new PolicyViolation("state_changed", "Tag choice, attributes or policy changed. Request a new preview.");
    }
    if (tagging.plan.action === "confirm") {
      throw new PolicyViolation("tag_decision_required", tagging.plan.reason);
    }
    if (tagging.plan.action === "apply") this.ensureOperation("update", confirmed);
    return state;
  }

  private async finishStructureTagging(
    preview: RenamePreview | MovePreview,
    document: BlockRecord,
    input: unknown,
    confirmed: boolean,
  ) {
    const { plan } = preview.tagging;
    if (plan.action === "skip") {
      return { tagStatus: "skipped", addedTags: [], reason: plan.reason };
    }
    try {
      const current = await this.assertExactDocumentAllowed(preview.source.documentId);
      if (!previewMatchesCurrent(snapshotDocument(document), current.document)) {
        throw new Error("Document changed before tagging");
      }
      const state = await this.checkStructureTagging(preview, input, confirmed);
      if (!state) throw new Error("Missing tag snapshot");
      const once = this.policy.tagging.mode === "once";
      await this.appendTagAttrs(document.id, state.attrs, plan.tags);
      const expected = [...state.tags, ...plan.tags];
      // The kernel can acknowledge a write before the new attributes are visible.
      // Poll reads only. Never replay the attribute or structure mutation.
      await waitReadback(
        () => this.tagState(document.id),
        after => expected.every(tag => after.tags.includes(tag)) && (!once || after.alreadyTagged),
      );
      return { tagStatus: "applied", addedTags: plan.tags, reason: plan.reason };
    } catch (error) {
      return {
        tagStatus: "failed", addedTags: [],
        reason: "Structure verified. Do not repeat the move or rename. Inspect the document tags before using apply_tags.",
        tagError: error instanceof Error ? error.message : String(error),
      };
    }
  }

  private structureTagPreview({ plan, updateDecision }: StructureTagging) {
    return { scope: "document", ...plan, updateDecision };
  }

  private renamePreviewResult(
    preview: RenamePreview,
  ): Record<string, unknown> {
    return {
      mode: "preview",
      previewToken: preview.token,
      expiresAt: new Date(preview.expiresAt).toISOString(),
      source: preview.source,
      proposed: {
        newTitle: preview.newTitle,
        targetHPath: preview.targetHPath,
        subtreeDocumentCount: preview.subtreeDocumentCount,
      },
      policyDecision: this.policy.operations.rename,
      tagging: this.structureTagPreview(preview.tagging),
      requiresUserConfirmation:
        this.policy.operations.rename === "confirm" || preview.tagging.updateDecision === "confirm",
      nextStep: preview.tagging.plan.action === "confirm"
        ? "Request a new preview with tagging.decision='add' or 'skip'."
        : "If approved, call rename_note with unchanged arguments, this previewToken, and confirmed=true when required.",
    };
  }

  private async prepareRename(
    documentIdValue: unknown,
    newTitleValue: unknown,
    tagging: unknown,
  ): Promise<RenamePreview> {
    this.ensureOperationCanPreview("rename");
    const context = await this.assertExactDocumentAllowed(
      documentIdValue,
    );
    const newTitle = documentTitleInput(newTitleValue);
    if (newTitle === context.document.content) {
      throw new PolicyViolation(
        "invalid_request",
        "The new title is identical to the current title",
      );
    }
    const targetHPath = replaceHumanPathTitle(
      context.document.hpath,
      newTitle,
    );
    await this.assertNoNameCollision(
      context.document.box,
      targetHPath,
      context.document.id,
    );
    return this.saveStructurePreview<RenamePreview>({
      kind: "rename",
      tagging: (await this.planStructureTagging(context.document.id, tagging)).tagging,
      source: snapshotDocument(context.document),
      newTitle,
      targetHPath,
      subtreeDocumentCount:
        await this.client.countDocumentTree(context.document),
    });
  }

  private async executeRename(
    input: Record<string, unknown>,
    confirmed: boolean,
  ): Promise<Record<string, unknown>> {
    const pending = this.getStructurePreview<RenamePreview>(
      input.previewToken,
      "rename",
    );
    this.ensureOperation("rename", confirmed);
    const documentId = assertSiyuanId(
      input.documentId,
      "documentId",
    );
    const newTitle = documentTitleInput(input.newTitle);
    if (
      pending.source.documentId !== documentId ||
      pending.newTitle !== newTitle
    ) {
      throw new PolicyViolation(
        "invalid_request",
        "The execution request does not match the prepared rename preview",
      );
    }

    if (pending.tagging.updateDecision) this.ensureOperation("update", confirmed);
    const preview = this.consumeStructurePreview<RenamePreview>(
      input.previewToken,
      "rename",
    );
    const context = await this.assertExactDocumentAllowed(documentId);
    if (!previewMatchesCurrent(preview.source, context.document)) {
      throw new PolicyViolation(
        "state_changed",
        "The document changed after preview; request a new rename preview",
      );
    }
    await this.assertNoNameCollision(
      context.document.box,
      preview.targetHPath,
      context.document.id,
    );

    await this.checkStructureTagging(preview, input.tagging, confirmed);
    await this.runBodyWrite(
      () => this.client.renameDocument(context.document.id, newTitle),
      `rename_note (documentId=${context.document.id})`,
    );
    const after = await this.waitForStructureState(
      context.document.id,
      (document) =>
        document.content === newTitle &&
        document.hpath === preview.targetHPath &&
        document.box === preview.source.notebookId,
    );
    return {
      mode: "executed",
      documentId: after.id,
      notebookId: after.box,
      previousTitle: preview.source.title,
      title: after.content,
      previousHPath: preview.source.hPath,
      hPath: after.hpath,
      verified: true,
      ...await this.finishStructureTagging(preview, after, input.tagging, confirmed),
    };
  }

  private async registerRenameTool(): Promise<void> {
    await this.registerTool(
      "rename_note",
      genericToolConfig(
        "Safely Rename an Allowed Note",
        "Renames an allowed document through a two-step preview token. Checks policy, state, subtree size, and conflicts. Keep tagging unchanged. Check tagStatus separately after title verification.",
        {
          type: "object",
          properties: {
            documentId: {
              type: "string",
              description:
                "Exact document ID. Child block IDs are rejected.",
            },
            newTitle: {
              type: "string",
              description: "Proposed document title, 1-256 characters.",
            },
            tagging: taggingProperty(),
            previewToken: {
              type: "string",
              description:
                "Omit to preview. Supply the one-time token returned by the preview to execute.",
            },
            confirmed: confirmedProperty(),
          },
          required: ["documentId", "newTitle"],
          additionalProperties: false,
        },
        false,
      ),
      async (input) => {
        const executing = Boolean(optionalString(input.previewToken));
        const confirmed = input.confirmed === true;
        const documentId = optionalString(input.documentId);
        return this.runTool(
          executing ? "rename" : "rename_preview",
          !executing,
          {
            documentId,
            confirmed,
            preview: !executing,
          },
          async () => {
            if (executing) {
              return this.executeRename(input, confirmed);
            }
            return this.renamePreviewResult(
              await this.prepareRename(
                input.documentId,
                input.newTitle,
                input.tagging,
              ),
            );
          },
        );
      },
    );
  }

  private movePreviewResult(
    preview: MovePreview,
  ): Record<string, unknown> {
    const moveDecision = this.policy.operations.move;
    const crossDecision = preview.crossNotebook
      ? this.policy.operations.moveAcrossNotebooks
      : undefined;
    return {
      mode: "preview",
      previewToken: preview.token,
      expiresAt: new Date(preview.expiresAt).toISOString(),
      source: preview.source,
      destination: {
        notebookId: preview.targetNotebookId,
        parent: preview.targetParent,
        targetHPath: preview.targetHPath,
        crossNotebook: preview.crossNotebook,
      },
      subtreeDocumentCount: preview.subtreeDocumentCount,
      tagging: this.structureTagPreview(preview.tagging),
      policyDecisions: {
        move: moveDecision,
        moveAcrossNotebooks: crossDecision,
      },
      requiresUserConfirmation:
        moveDecision === "confirm" || crossDecision === "confirm" || preview.tagging.updateDecision === "confirm",
      nextStep: preview.tagging.plan.action === "confirm"
        ? "Request a new preview with tagging.decision='add' or 'skip'."
        : "If approved, call move_note with unchanged arguments, this previewToken, and confirmed=true when required.",
    };
  }

  private async prepareMove(
    input: Record<string, unknown>,
  ): Promise<MovePreview> {
    this.ensureOperationCanPreview("move");
    const sourceContext = await this.assertExactDocumentAllowed(
      input.documentId,
    );
    const targetNotebook = await this.assertNotebookAllowed(
      input.targetNotebookId,
    );
    if (targetNotebook.closed) {
      throw new PolicyViolation(
        "invalid_request",
        "The target notebook is closed",
      );
    }

    const targetParentId = optionalString(
      input.targetParentDocumentId,
    );
    let targetParent: DocumentContext | undefined;
    if (targetParentId) {
      targetParent = await this.assertExactDocumentAllowed(
        targetParentId,
        "targetParentDocumentId",
      );
      if (targetParent.document.box !== targetNotebook.id) {
        throw new PolicyViolation(
          "invalid_request",
          "The target parent does not belong to targetNotebookId",
        );
      }
      if (
        isSameOrDescendantPath(
          targetParent.document.path,
          sourceContext.document.path,
        )
      ) {
        throw new PolicyViolation(
          "invalid_request",
          "A document cannot be moved into itself or its descendants",
        );
      }
    }

    const crossNotebook =
      sourceContext.document.box !== targetNotebook.id;
    if (crossNotebook) {
      this.ensureOperationCanPreview("moveAcrossNotebooks");
    }
    const targetId = targetParent?.document.id ?? targetNotebook.id;
    if (documentParentId(sourceContext.document) === targetId) {
      throw new PolicyViolation(
        "invalid_request",
        "The document is already in the requested parent location",
      );
    }

    const targetHPath = joinHumanPath(
      targetParent?.document.hpath ?? "",
      sourceContext.document.content,
    );
    await this.assertNoNameCollision(
      targetNotebook.id,
      targetHPath,
      sourceContext.document.id,
    );

    return this.saveStructurePreview<MovePreview>({
      kind: "move",
      tagging: (await this.planStructureTagging(sourceContext.document.id, input.tagging)).tagging,
      source: snapshotDocument(sourceContext.document),
      targetNotebookId: targetNotebook.id,
      targetParent: targetParent
        ? snapshotDocument(targetParent.document)
        : undefined,
      targetHPath,
      crossNotebook,
      subtreeDocumentCount:
        await this.client.countDocumentTree(sourceContext.document),
    });
  }

  private async executeMove(
    input: Record<string, unknown>,
    confirmed: boolean,
  ): Promise<Record<string, unknown>> {
    const pending = this.getStructurePreview<MovePreview>(
      input.previewToken,
      "move",
    );
    this.ensureOperation("move", confirmed);
    if (pending.crossNotebook) {
      this.ensureOperation("moveAcrossNotebooks", confirmed);
    }

    const documentId = assertSiyuanId(
      input.documentId,
      "documentId",
    );
    const targetNotebookId = assertSiyuanId(
      input.targetNotebookId,
      "targetNotebookId",
    );
    const targetParentDocumentId = optionalString(
      input.targetParentDocumentId,
    );
    if (
      pending.source.documentId !== documentId ||
      pending.targetNotebookId !== targetNotebookId ||
      pending.targetParent?.documentId !== targetParentDocumentId
    ) {
      throw new PolicyViolation(
        "invalid_request",
        "The execution request does not match the prepared move preview",
      );
    }

    if (pending.tagging.updateDecision) this.ensureOperation("update", confirmed);
    const preview = this.consumeStructurePreview<MovePreview>(
      input.previewToken,
      "move",
    );
    const sourceContext =
      await this.assertExactDocumentAllowed(documentId);
    if (!previewMatchesCurrent(preview.source, sourceContext.document)) {
      throw new PolicyViolation(
        "state_changed",
        "The source document changed after preview; request a new move preview",
      );
    }
    await this.assertNotebookAllowed(preview.targetNotebookId);

    let currentTargetParent: DocumentContext | undefined;
    if (preview.targetParent) {
      currentTargetParent = await this.assertExactDocumentAllowed(
        preview.targetParent.documentId,
        "targetParentDocumentId",
      );
      if (
        !previewMatchesCurrent(
          preview.targetParent,
          currentTargetParent.document,
        )
      ) {
        throw new PolicyViolation(
          "state_changed",
          "The target parent changed after preview; request a new move preview",
        );
      }
      if (
        currentTargetParent.document.box !==
        preview.targetNotebookId
      ) {
        throw new PolicyViolation(
          "state_changed",
          "The target parent is no longer in the prepared notebook",
        );
      }
      if (
        isSameOrDescendantPath(
          currentTargetParent.document.path,
          sourceContext.document.path,
        )
      ) {
        throw new PolicyViolation(
          "invalid_request",
          "A document cannot be moved into itself or its descendants",
        );
      }
    }
    await this.assertNoNameCollision(
      preview.targetNotebookId,
      preview.targetHPath,
      sourceContext.document.id,
    );

    const targetId =
      currentTargetParent?.document.id ?? preview.targetNotebookId;
    await this.checkStructureTagging(preview, input.tagging, confirmed);
    await this.runBodyWrite(
      () => this.client.moveDocument(sourceContext.document.id, targetId),
      `move_note (documentId=${sourceContext.document.id})`,
    );
    const expectedParentDirectory = currentTargetParent
      ? documentDirectory(currentTargetParent.document.path)
      : "/";
    const after = await this.waitForStructureState(
      sourceContext.document.id,
      (document) =>
        document.box === preview.targetNotebookId &&
        documentParentDirectory(document.path) ===
          expectedParentDirectory &&
        document.hpath === preview.targetHPath,
    );
    return {
      mode: "executed",
      documentId: after.id,
      previousNotebookId: preview.source.notebookId,
      notebookId: after.box,
      previousPath: preview.source.path,
      path: after.path,
      previousHPath: preview.source.hPath,
      hPath: after.hpath,
      targetParentDocumentId:
        currentTargetParent?.document.id ?? null,
      crossNotebook: preview.crossNotebook,
      subtreeDocumentCount: preview.subtreeDocumentCount,
      verified: true,
      ...await this.finishStructureTagging(preview, after, input.tagging, confirmed),
    };
  }

  private async registerMoveTool(): Promise<void> {
    await this.registerTool(
      "move_note",
      genericToolConfig(
        "Safely Move an Allowed Note Tree",
        "Moves one document and its descendants through a two-step preview token. Both notebooks must be allowed. Cross-notebook moves are denied by default. Keep tagging unchanged. Check tagStatus for the named document only.",
        {
          type: "object",
          properties: {
            documentId: {
              type: "string",
              description:
                "Exact source document ID. Its full descendant tree moves with it.",
            },
            targetNotebookId: {
              type: "string",
              description:
                "Allowed destination notebook ID.",
            },
            targetParentDocumentId: {
              type: "string",
              description:
                "Optional exact destination parent document ID. Omit to move to the notebook root.",
            },
            tagging: taggingProperty(),
            previewToken: {
              type: "string",
              description:
                "Omit to preview. Supply the one-time token returned by the preview to execute.",
            },
            confirmed: confirmedProperty(),
          },
          required: ["documentId", "targetNotebookId"],
          additionalProperties: false,
        },
        false,
      ),
      async (input) => {
        const executing = Boolean(optionalString(input.previewToken));
        const confirmed = input.confirmed === true;
        const documentId = optionalString(input.documentId);
        const targetNotebookId = optionalString(
          input.targetNotebookId,
        );
        return this.runTool(
          executing ? "move" : "move_preview",
          !executing,
          {
            documentId,
            targetNotebookId,
            confirmed,
            preview: !executing,
          },
          async () => {
            if (executing) {
              return this.executeMove(input, confirmed);
            }
            return this.movePreviewResult(
              await this.prepareMove(input),
            );
          },
        );
      },
    );
  }

  private async registerDeleteTool(): Promise<void> {
    await this.registerTool(
      "delete_note",
      genericToolConfig(
        "Delete Allowed Note",
        "Deletes an allowed document. This tool always requires confirmed=true and an exact expectedTitle match, even if the operation policy is allow.",
        {
          type: "object",
          properties: {
            documentId: { type: "string" },
            expectedTitle: {
              type: "string",
              description:
                "Exact current title returned by read_note.",
            },
            confirmed: confirmedProperty(),
          },
          required: ["documentId", "expectedTitle", "confirmed"],
          additionalProperties: false,
        },
        false,
      ),
      async (input) => {
        const confirmed = input.confirmed === true;
        const documentId =
          typeof input.documentId === "string"
            ? input.documentId
            : undefined;
        return this.runTool(
          "delete",
          false,
          { documentId, confirmed },
          async () => {
            if (!confirmed) {
              throw new PolicyViolation(
                "confirmation_required",
                "Deletion always requires explicit user confirmation",
              );
            }
            this.ensureOperation("delete", confirmed);
            // Exact document identity (same as rename/move): a child block
            // ID must never resolve to its root document for deletion —
            // the deleted target must be exactly the requested document.
            const context = await this.assertExactDocumentAllowed(
              input.documentId,
            );
            const expectedTitle = stringInput(
              input.expectedTitle,
              "expectedTitle",
              { maxLength: 512 },
            );
            if (expectedTitle !== context.document.content) {
              throw new PolicyViolation(
                "invalid_request",
                "expectedTitle does not match the current document title",
              );
            }
            await this.client.removeDocument(context.document.id);
            return {
              documentId: context.document.id,
              deleted: true,
            };
          },
        );
      },
    );
  }

  private async registerApplyTagsTool(): Promise<void> {
    await this.registerTool(
      "apply_tags",
      genericToolConfig(
        "Apply Optional Tags to Allowed Note",
        "Appends custom or AI-generated tags to an allowed document without replacing existing tags. Obeys update permission and off/ask/always/once tag policy.",
        {
          type: "object",
          properties: {
            documentId: { type: "string" },
            tagging: taggingProperty(),
            confirmed: confirmedProperty(),
          },
          required: ["documentId", "tagging"],
          additionalProperties: false,
        },
        false,
      ),
      async (input) => {
        const confirmed = input.confirmed === true;
        const documentId =
          typeof input.documentId === "string"
            ? input.documentId
            : undefined;
        return this.runTool(
          "apply_tags",
          false,
          { documentId, confirmed },
          async () => {
            this.ensureOperation("update", confirmed);
            const context = await this.assertDocumentAllowed(
              input.documentId,
            );
            const tagResult = await this.applyTags(
              context.document.id,
              "update",
              input.tagging,
            );
            return {
              documentId: context.document.id,
              ...tagResult,
            };
          },
        );
      },
    );
  }

  private async registerTagSuggestionTool(): Promise<void> {
    await this.registerTool(
      "suggest_tags",
      genericToolConfig(
        "Prepare or Validate AI Tag Suggestions",
        "Returns active AI-tagging constraints and normalizes candidate tags generated from final note content. It never writes tags.",
        {
          type: "object",
          properties: {
            documentId: {
              type: "string",
              description:
                "Optional allowed target document ID.",
            },
            title: { type: "string" },
            candidateTags: {
              type: "array",
              items: { type: "string" },
            },
            existingTags: {
              type: "array",
              items: { type: "string" },
            },
          },
          additionalProperties: false,
        },
        true,
      ),
      async (input) => {
        const documentId =
          typeof input.documentId === "string"
            ? input.documentId
            : undefined;
        return this.runTool(
          "suggest_tags",
          true,
          { documentId },
          async () => {
            let existingTags = normalizeTags(input.existingTags);
            if (documentId) {
              const context = await this.assertDocumentAllowed(
                documentId,
              );
              existingTags = (await this.tagState(context.document.id))
                .tags;
            }
            const candidates = normalizeTags(input.candidateTags)
              .filter((tag) => !existingTags.includes(tag))
              .slice(0, this.policy.tagging.ai.maxTags);
            return {
              documentId,
              mode: this.policy.tagging.mode,
              provider: this.policy.tagging.ai.provider,
              applyMode: this.policy.tagging.ai.applyMode,
              maxTags: this.policy.tagging.ai.maxTags,
              fixedTags: this.policy.tagging.fixedTags,
              existingTags,
              candidateTags: candidates,
              requiresConfirmation:
                this.policy.tagging.mode === "ask" ||
                this.policy.tagging.ai.applyMode === "propose",
              instruction:
                candidates.length === 0
                  ? "Generate concise retrieval-oriented tags from the final note content, then call suggest_tags again with candidateTags."
                  : "Use apply_tags or a write tool with tagging.decision='add' after any required user confirmation.",
            };
          },
        );
      },
    );
  }

  private async registerSummaryTool(): Promise<void> {
    await this.registerTool(
      "prepare_summary",
      genericToolConfig(
        "Prepare Allowed Note for AI Summary",
        "Reads an allowed note and returns bounded Markdown plus active summary-tag constraints. The calling Agent produces the summary; use update_note or create_note only after user intent is clear.",
        {
          type: "object",
          properties: {
            documentId: { type: "string" },
            maxChars: { type: "number" },
            confirmed: confirmedProperty(),
          },
          required: ["documentId"],
          additionalProperties: false,
        },
        true,
      ),
      async (input) => {
        const confirmed = input.confirmed === true;
        const documentId =
          typeof input.documentId === "string"
            ? input.documentId
            : undefined;
        return this.runTool(
          "summarize",
          true,
          { documentId, confirmed },
          async () => ({
            note: await this.readDocumentResult(
              input.documentId,
              input.maxChars,
              confirmed,
            ),
            summaryInstructions: [
              "Preserve decisions, unresolved questions, dates, names, links, and explicit action items.",
              "Separate facts from inference.",
              "Do not write the summary back unless the user requested persistence.",
            ],
            tagging: {
              enabled:
                this.policy.tagging.operations.summarize &&
                this.policy.tagging.mode !== "off",
              mode: this.policy.tagging.mode,
              ai: this.policy.tagging.ai,
            },
          }),
        );
      },
    );
  }

  private async registerMemoryTool(): Promise<void> {
    await this.registerTool(
      "save_memory",
      genericToolConfig(
        "Persist an AI Memory Note",
        "Persists a user-approved memory as a new note or appends it to an existing allowed memory document. This is a convenience workflow over create/append with the memory tag policy.",
        {
          type: "object",
          properties: {
            documentId: {
              type: "string",
              description:
                "Existing allowed memory document to append. Omit to create.",
            },
            notebookId: {
              type: "string",
              description:
                "Required when creating a new memory document.",
            },
            title: {
              type: "string",
              description:
                "Required when creating a new memory document.",
            },
            parentPath: { type: "string" },
            markdown: { type: "string" },
            tagging: taggingProperty(),
            confirmed: confirmedProperty(),
          },
          required: ["markdown"],
          additionalProperties: false,
        },
        false,
      ),
      async (input) => {
        const confirmed = input.confirmed === true;
        const content =
          typeof input.markdown === "string"
            ? input.markdown
            : undefined;
        const documentId =
          typeof input.documentId === "string"
            ? input.documentId
            : undefined;
        const notebookId =
          typeof input.notebookId === "string"
            ? input.notebookId
            : undefined;
        return this.runTool(
          "memory",
          false,
          {
            documentId,
            notebookId,
            confirmed,
            contentLength: content?.length,
          },
          async () => {
            const markdown = stringInput(
              input.markdown,
              "markdown",
              { maxLength: MAX_MARKDOWN_LENGTH },
            );
            if (documentId) {
              this.ensureOperation("append", confirmed);
              const context = await this.assertDocumentAllowed(
                documentId,
              );
              await this.ensureTagDecisionReady(
                "memory",
                input.tagging,
                context.document.id,
              );
              await this.runBodyWrite(
                () =>
                  this.client.appendMarkdown(context.document.id, markdown),
                `save_memory body write (append, documentId=${context.document.id})`,
              );
              const tagResult = await this.applyTagsAfterBodyWrite(
                context.document.id,
                "memory",
                input.tagging,
                false,
              );
              return {
                mode: "append",
                documentId: context.document.id,
                ...tagResult,
              };
            }

            this.ensureOperation("create", confirmed);
            const notebook = await this.assertNotebookAllowed(
              input.notebookId,
            );
            const title = stringInput(input.title, "title", {
              maxLength: 256,
            });
            await this.ensureTagDecisionReady(
              "memory",
              input.tagging,
            );
            const createdId = await this.runBodyWrite(
              () =>
                this.client.createDocument({
                  notebookId: notebook.id,
                  title,
                  parentPath:
                    typeof input.parentPath === "string"
                      ? input.parentPath
                      : undefined,
                  markdown,
                }),
              "save_memory body write (create)",
            );
            const tagResult = await this.applyTagsAfterBodyWrite(
              createdId,
              "memory",
              input.tagging,
              false,
            );
            return {
              mode: "create",
              documentId: createdId,
              notebookId: notebook.id,
              ...tagResult,
            };
          },
        );
      },
    );
  }

  private async registerAuditTool(): Promise<void> {
    await this.registerTool(
      "get_audit_log",
      genericToolConfig(
        "Get SiYuanMaster Audit Log",
        "Returns recent policy-aware plugin operations. Content is never stored in the audit log; only metadata, outcomes, lengths, and tag counts are recorded.",
        {
          type: "object",
          properties: {
            limit: {
              type: "number",
              description: "Number of entries, 1-200. Default 50.",
            },
          },
          additionalProperties: false,
        },
        true,
      ),
      async (input) =>
        this.runTool(
          "get_audit_log",
          true,
          {},
          async () => {
            const entries = await this.audit.list(
              boundedInteger(input.limit, 50, 1, 200),
            );
            return {
              count: entries.length,
              entries,
              /** Entries lost to storage persistence failures since plugin
               * start — audit is best-effort and never blocks a tool. */
              writeFailures: this.audit.writeFailureCount,
            };
          },
        ),
    );
  }
}

new SiYuanMasterKernelPlugin();
