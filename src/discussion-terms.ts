// Lexical scope for the optional temporal tool only. Assembly never needs
// to classify a question. Tokens retain their offsets in the original text.
const segmenter = new Intl.Segmenter(undefined,{granularity:"word"});
export const terms = (s:string) => Array.from(segmenter.segment(s))
  .filter(t=>t.isWordLike).map(t=>({word:t.segment.toLowerCase(),index:t.index}));
const numeric=(s:string)=>!!s&&[...s].every(c=>c>="0"&&c<="9");

// Keep the existing transcript vocabulary in one place.
const vocabulary = new Map([["prop",["prop","proposition"]],["proposition",["prop","proposition"]]]);
export function aliases(topic:string){
  const tokens=terms(topic);
  if(tokens.length!==2||!numeric(tokens[1].word))return [topic];
  const forms=vocabulary.get(tokens[0].word);
  return forms ? forms.map(f=>f+" "+tokens[1].word) : [topic];
}

export function numberedTerm(topic:string){
  const pair=terms(topic);
  if(pair.length!==2||!numeric(pair[1].word)||numeric(pair[0].word))return;
  const id=pair[1].word, names=new Set(aliases(topic).map(x=>terms(x)[0].word));
  return {id,offset(text:string){
    const doc=terms(text);
    const named=doc.findIndex((t,i)=>names.has(t.word)&&doc[i+1]?.word===id);
    // Ellipsis inside a labeled list requires a sibling from this namespace.
    const family=doc.some((t,i)=>names.has(t.word)&&numeric(doc[i+1]?.word));
    if(!family)return -1;
    const short=doc.findIndex((t,i)=>t.word===id&&i>0&&i+1<doc.length&&
      [":","(",";",","].includes(text.slice(0,t.index).trimEnd().slice(-1)));
    if(short>=0&&(named<0||short<named))return doc[short].index;
    return named<0?-1:doc[named].index;
  }};
}

const speech = new Set(["discuss","discussed","discussion","mention","mentions","mentioned","talk","talked","speak","spoke","conversation"]);
const ordinal = new Set(["first","earliest","initial"]);
const links = new Set(["of","about","the"]);
export function discussionOperands(query:string){
  const body=query.split("?")[0].trim();
  if(!body||body.length>4096)return;
  const tokens=terms(body);
  const predicate=tokens.findIndex(t=>speech.has(t.word));
  if(predicate<0||!tokens.some(t=>ordinal.has(t.word)))return;
  let start=predicate+1;
  const out:string[]=[];
  while(start<tokens.length){
    while(start<tokens.length && links.has(tokens[start].word))start++;
    if(start>=tokens.length)return;
    let end=start;
    while(end<tokens.length && tokens[end].word!=="or")end++;
    const name=body.slice(tokens[start].index,tokens[end]?.index).trim();
    if(!name||name.length>120||out.length===2)return;
    out.push(name);
    if(end===tokens.length)break;
    start=end+1;
    if(tokens[start]?.word==="our"&&speech.has(tokens[start+1]?.word))start+=2;
  }
  return out.length?out:undefined;
}
