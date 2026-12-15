import {test} from "node:test";
import assert from "node:assert/strict";
import {jiraDocument,jiraMarkdown} from "../dist/jira-documents.js";
import {confluenceMarkdown} from "../dist/confluence-markdown.js";
import {confluenceStorage} from "../dist/confluence-storage.js";
import {jiraMediaTools} from "../dist/media.js";
import {openOAuthStorage} from "../dist/oauth-storage.js";

test("Jira links retain parentheses, ignore titles and preserve fenced markup",()=>{
  assert.equal(jiraDocument('[label](https://example.org/a(b) "title")',false),'[label|https://example.org/a(b)]');
  const code = "```c++\n*a*\n\n```";
  assert.equal(jiraMarkdown(jiraDocument(code,false)),code);
  assert.equal(jiraMarkdown("a-b -gone- x-y"),"a-b ~~gone~~ x-y");
  assert.equal(jiraMarkdown(jiraDocument("- one\n  - two",false)),"- one\n  - two");
  assert.equal(jiraMarkdown(jiraDocument("- [x] one",true)),"- [x] one");
});

test("Confluence reads task state and explicit empty image alt",()=>{
  assert.equal(confluenceMarkdown(confluenceStorage("![](test.png)")),"![](test.png)");
  assert.match(confluenceMarkdown(confluenceStorage("- [x] done\n- [ ] next")),/\[x\] done[\s\S]*\[ \] next/);
  assert.match(confluenceStorage("```c++\nx\n\n```"),/cpp[\s\S]*x\n\]\]>/);
});

test("Jira decoded attachments preserve binary fallback and flag login pages",async()=>{
  const files=[Buffer.from("abc"),Buffer.from([255]),Buffer.from([0]),Buffer.from('<html><title>Log in</title>')];
  const api={request:async(path,opts)=>opts.bytes?files[Number(path.split("/").pop())]:
    {fields:{attachment:files.map((size,id)=>({id,filename:id+".txt",mimeType:"text/plain"}))}}};
  const [tool]=jiraMediaTools(api,true);
  const {content}=await tool.run({issue_key:"OPS-1",decode_text:true});
  assert.equal(content[1].text,"Attachment: 0.txt\n\nabc");
  assert.equal(JSON.parse(content[2].text).encoding,"base64");
  assert.equal(JSON.parse(content[3].text).encoding,"base64");
  assert.match(JSON.parse(content[0].text).failed[0].error,/login page/);
  assert.equal(JSON.parse((await tool.run({issue_key:"OPS-1"})).content[1].text).encoding,"base64");
});

test("OAuth storage requires explicit opt-in before loading external modules", async()=>{
  await assert.rejects(openOAuthStorage({ATLASSIAN_OAUTH_CLIENT_STORAGE_MODE:"factory",
    ATLASSIAN_OAUTH_CLIENT_STORAGE_FACTORY:"./unused.mjs"},"test","test"),/ALLOW_ARBITRARY_FACTORY/);
});
