import { useState } from 'react';
import { createRoot } from 'react-dom/client';
import { Decision } from '../../src/renderer/components/settings/pages/Decision';
import { Theme } from '../../src/renderer/theme/ThemeContext';
import { tokens } from '../../src/renderer/theme/tokens';
import type { DecisionApi, DecisionInput, DecisionSnapshot } from '../../src/shared/decision';
localStorage.setItem('lingxi.desktop.language','en');
let snapshot: DecisionSnapshot = {revision:'initial',activeProviderId:null,providers:[]};
let count=0,hold=false;
let release:(()=>void)|undefined;
let rejectTest:((error:Error)=>void)|undefined;
const listeners=new Set<(state:DecisionSnapshot)=>void>();
const calls:DecisionInput[]=[];
const testedProviders:string[]=[];
const publish=()=>{for(const listener of listeners)listener(structuredClone(snapshot));};
const api:DecisionApi={
 snapshot:async()=>structuredClone(snapshot),
 onChanged:listener=>{listeners.add(listener);return()=>listeners.delete(listener);},
 mutate:async command=>{
  if(hold){hold=false;await new Promise<void>(done=>{release=done;});}
  if(command.revision!==snapshot.revision)throw new Error('Decision settings changed in another window');
  let {providers,activeProviderId}=snapshot;
  const existing=providers.find(provider=>provider.id===command.providerId);
  if(command.action==='activate'){
   activeProviderId=command.providerId;
  }else if(command.action==='remove'){
   providers=providers.filter(provider=>provider.id!==command.providerId);
   if(activeProviderId===command.providerId)activeProviderId=null;
  }else{
   const provider={id:existing?.id??crypto.randomUUID(),configuration:command.configuration,credentialConfigured:command.credential===undefined?existing?.credentialConfigured??false:!!command.credential};
   if(!providers.length)activeProviderId=provider.id;
   providers=existing?providers.map(entry=>entry===existing?provider:entry):[...providers,provider];
  }
  snapshot={revision:`r${++count}`,activeProviderId,providers};publish();return structuredClone(snapshot);
 },
 evaluate:async(_id,input,providerId)=>{
  const provider=snapshot.providers.find(entry=>entry.id===(providerId??snapshot.activeProviderId));
  if(!provider)throw new Error('Provider unavailable');
  calls.push(structuredClone(input));
  testedProviders.push(provider.configuration.model);
  if(hold){hold=false;await new Promise<void>((done,reject)=>{release=done;rejectTest=reject;});}
  return {state_revision:0,answers:Object.fromEntries(Object.entries(input.questions).map(([name,q])=>[name,q.type==='binary'?{type:'binary',probability:0.9}:q.type==='choice'?{type:'choice',option:Object.keys(q.options)[0],probabilities:null,confidence:null}:{type:'score',value:0.5,probabilities:null,confidence:null}])),usage:{input_tokens:10,output_tokens:null},actual_model:'served-model',elapsed_ms:12};
 },
 cancel:async()=>{rejectTest?.(new Error('Decision operation cancelled'));rejectTest=undefined;},
};
const fixture={calls,testedProviders,hold(){hold=true;},release(){release?.();release=undefined;},external(){
 snapshot={...snapshot,revision:`r${++count}`,providers:snapshot.providers.map(provider=>provider.id===snapshot.activeProviderId?{id:provider.id,credentialConfigured:false,configuration:{source:'jev',protocol:'typesafe_systemone',endpoint:'https://api.typesafe.ai/v1/systemone',model:'external-model'}}:provider)};
 publish();
}};
Object.assign(window,{lingxi:{decision:api,providerAccounts:{snapshot:async()=>({accounts:[]})}},decisionFixture:fixture});
function Fixture(){const[dark,setDark]=useState(false);Object.assign(fixture,{setDark});const t=tokens(dark);return <Theme.Provider value={t}><main style={{height:'100vh',overflow:'auto',background:t.windowBg}}><div style={{maxWidth:720,padding:24,margin:'0 auto'}}><Decision/></div></main></Theme.Provider>;}
createRoot(document.getElementById('root')!).render(<Fixture/>);
