import { createServer } from 'node:http';
import { once } from 'node:events';

export async function localDataCenter(t) {
let labels=['existing'];
const requests=[];
const fixture=(method,url,body)=>{
  const p=url.pathname;
  if (p.endsWith('/project/OPS/versions')) return [200,[{id:'7',name:'compat-fixture',released:false}]];
  if (p.endsWith('/createmeta/OPS/issuetypes')) {
    const second=url.searchParams.get('startAt')==='1';
    return [200,{values:[{id:second?'8':'7',name:second?'Fixture bug':'Task'}],total:2,maxResults:1,startAt:+second}];
  }
  if (p.endsWith('/createmeta/OPS/issuetypes/8')) return [200,{values:[{fieldId:'summary',name:'Fixture title',required:true,schema:{type:'string'}}],total:1}];
  if (p.endsWith('/content/42')) return [200,{id:'42',title:'Fixture page',space:{key:'OPS',name:'Operations'},body:{storage:{value:'<p>Hello viewer</p>'}},version:{number:3}}];
  if (p.endsWith('/content/42/child/comment')) return [200,{results:[
    {id:'12',body:{view:{value:'<p>Fixture footer</p>'}}},
    {id:'13',body:{view:{value:'<p>Fixture inline</p>'}},extensions:{location:'inline',inlineProperties:{originalSelection:'Fixture selection'}}}
  ]}];
  if (p.endsWith('/backlog/issue')&&method==='POST') return [204,null];
  if (p.endsWith('/content/42/label')) {
    if (method==='POST') labels.push(...(Array.isArray(body)?body:[body]).map(r=>r.name));
    return [200,{results:labels.map((name,i)=>({id:String(i),prefix:'global',name}))}];
  }
  if (p.endsWith('/issue/OPS-2')) return [200,{id:'9',key:'OPS-2',self:'http://127.0.0.1:1/jira/rest/api/2/issue/9',fields:{summary:'Fixture issue',description:'Hello *friend*',issuetype:{id:'8',name:'Task',subtask:false},status:{id:'1',name:'Open'},labels:['fixture'],priority:{id:'1',name:'High'}}}];
  return [404,{message:'Fixture not found'}];
};
const server=createServer(async(req,res)=>{
 const chunks=[];for await(const c of req)chunks.push(c);
 const body=chunks.length?JSON.parse(Buffer.concat(chunks).toString()):null;
 const url=new URL(req.url,'http://127.0.0.1');
 const [status,result]=fixture(req.method,url,body);
 requests.push({method:req.method,path:req.url,body,status});
 res.writeHead(status,{'Content-Type':'application/json'}).end(result?JSON.stringify(result):undefined);
});
server.listen(0,'127.0.0.1');
await once(server,'listening');
const port=server.address().port;
const env={JIRA_URL:`http://127.0.0.1:${port}/jira`,JIRA_PERSONAL_TOKEN:'fixture',CONFLUENCE_URL:`http://127.0.0.1:${port}/wiki`,CONFLUENCE_PERSONAL_TOKEN:'fixture',TOOLSETS:'all',NO_PROXY:'127.0.0.1',ATLASSIAN_RETRY_TOTAL:'0'};
t.after(() => {server.close(); server.closeAllConnections();});
 return { env, requests, origin: "http://127.0.0.1:" + port };
}
export const probes=[
 ['jira_get_project_versions',{project_key:'OPS'}],
 ['jira_get_project_issue_types',{project_key:'OPS'}],
 ['jira_get_create_fields',{project_key:'OPS',issue_type_id:'8'}],
 ['jira_move_issues_to_backlog',{issue_keys:'OPS-2,OPS-3'}],
 ['confluence_get_labels',{page_id:'42'}],
 ['confluence_add_label',{page_id:'42',name:'reviewed'}],
 ['confluence_get_comments',{page_id:'42'}],
 ['confluence_get_inline_comments',{page_id:'42'}],
 ['confluence_get_labels',{page_id:'404'}],
 ['jira_get_project_versions',{project_key:'!'}],
 ['jira_get_issue',{issue_key:'OPS-2',comment_limit:0}],
 ['confluence_get_page',{page_id:'42'}],
];
