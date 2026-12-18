import {createHash} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import path from 'node:path';
import {readPrivacy} from '@agentbay/core';
import {readQuestions} from './conversations.js';
import type {Reference} from './projectReview.js';

const [dir,number,start='0']=process.argv.slice(2);
try {
  // Legacy catalogs do not carry enough provenance to filter every cached field.
  if (readPrivacy().excluded.length ||
      (path.basename(path.dirname(dir))==='.agentbay' && readPrivacy(path.dirname(path.dirname(dir))).excluded.length)) throw Error();
  if(!/^[1-9]\d*$/.test(number) || !/^\d+$/.test(start)) throw Error();
  const raw=await readFile(path.join(dir,'sources.json'),'utf8');
  const catalog=JSON.parse(await readFile(path.join(dir,'catalog.json'),'utf8'));
  if(catalog.sourceHash && catalog.sourceHash!==createHash('sha256').update(raw).digest('hex')) throw Error();
  const refs:Reference[]=JSON.parse(raw);
  const {session,root,source}=refs[Number(number)-1];
  const {text,modified}=await readQuestions(session,[source],root);
  const offset=Number(start);
  if(offset>=text.length) throw Error();
  let end=Math.min(offset+16000,text.length);
  if(end<text.length && /[\uD800-\uDBFF]/.test(text[end-1])) end--;
  console.log(JSON.stringify({key:session.toolId+':'+session.sessionId,number:Number(number),modified,offset,next:end<text.length?end:null,
    text:text.slice(offset,end)}));
} catch {
  console.error('无法读取该段问答。请检查编号、偏移量、文件变更或访问限制。');
  process.exitCode=1;
}
