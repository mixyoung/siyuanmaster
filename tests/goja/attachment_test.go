package attachmenttest

import (
	"os/exec"
	"testing"

	"github.com/dop251/goja"
)

// Run the shipping TypeScript implementation in SiYuan 3.9.0's JS engine.
// Only the HTTP transport is mocked. No SiYuan instance or credentials needed.
func TestAttachmentRoundTrip(t *testing.T) {
	cmd := exec.Command("node", "-e", `
		const {buildSync} = require("esbuild");
		const bundle = buildSync({entryPoints:["src/native-writes.ts"],bundle:true,
			globalName:"uploads",format:"iife",minify:true,write:false,target:"es2022"});
		process.stdout.write(bundle.outputFiles[0].contents);
	`)
	cmd.Dir = "../.."
	script, err := cmd.Output()
	if err != nil {
		t.Fatal(err)
	}
	vm := goja.New()
	if _, err = vm.RunString(string(script)); err != nil {
		t.Fatal(err)
	}
	result, err := vm.RunString(`
		(async () => {
			for (const name of ["PL.txt", "03_发布顺序与账号设置.txt", "渠道 01_选题.md",
				"观众反打_第2秒.png", "Σχήμα-資料-𠮷.txt"]) {
				const file = uploads.attachmentPayload({fileName:name, base64:"YWJj",
					expectedFileHash:"ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"});
				const path = "assets/" + name.replace(".", "-20261220000000-test123.");
				const calls = [];
				const client = {fetch: async (url, opts) => {
					calls.push(opts.method);
					if (url === "/api/asset/upload") return {ok:true,json:async()=>({
						code:0,data:{succMap:{[name]:path}}})};
					if (url !== "/assets/" + encodeURIComponent(path.slice(7))) throw Error("wrong path");
					return {ok:true, arrayBuffer:async()=>file.bytes.buffer};
				}};
				const r = await uploads.uploadAttachment({client}, {id:"20261220000000-test000"}, file);
				if (!r.verified || r.assetPath !== path || calls.join() !== "POST,GET") throw Error(name);
			}
			for (const name of ["../a.txt","a/b.txt","C:\\bad.txt","a.txt\n","a.html","✕.txt"]) {
				let rejected = false;
				try { uploads.attachmentName(name); } catch(e) { rejected = e.code === "invalid_request"; }
				if (!rejected) throw Error("accepted invalid name");
			}
			return "verified";
		})()
	`)
	if err != nil {
		t.Fatal(err)
	}
	p := result.Export().(*goja.Promise)
	if p.State() != goja.PromiseStateFulfilled || p.Result().String() != "verified" {
		t.Fatalf("attachment round trip failed: %v", p.Result())
	}
}
