import { useState } from 'react';
import { createRoot } from 'react-dom/client';
import { fixtureAccountSnapshot } from './provider-accounts-mock';
import { DECISION_MODEL_ID } from '../../src/shared/decision';
import { setLanguagePreference } from '../../src/renderer/i18n/useI18n';
import type { PageContentProps } from '../../src/renderer/components/settings/SettingsScreen';
import { Decision } from '../../src/renderer/components/settings/pages/Decision';
import { Theme } from '../../src/renderer/theme/ThemeContext';
import { tokens } from '../../src/renderer/theme/tokens';
import type { DecisionApi, DecisionInput, DecisionSnapshot } from '../../src/shared/decision';
localStorage.setItem('lingxi.desktop.language','en');
let snapshot: DecisionSnapshot = {revision:'initial',activeProviderId:null,providers:[]};
const directory = fixtureAccountSnapshot(['openai', 'gemini', 'openrouter', 'openai-chatgpt', 'gemini', 'deepseek', 'anthropic']);
directory.accounts.forEach((account, index) => { account.displayName = ['Personal', 'Work', 'Shared', 'Subscription', 'Disabled', 'Chat', 'Other'][index]; });
directory.accounts[4].enabled = false;
let empty = false;
let publishAccounts = (_value: typeof directory) => {};
let accountReads = 0;
const providerAccounts = { snapshot: async () => {
  accountReads++;
  const value = structuredClone(empty ? fixtureAccountSnapshot([]) : directory);
  publishAccounts(value);
  return value;
} };
const bridge = {
  desktop: {currentModel:'gemini/gemini-chat'},
  providerSettings: {}, reloadProviderSettings: async () => {},
  providerAccounts,
} as unknown as PageContentProps['bridge'];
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
  if(command.action==='selectModel'){
   snapshot={...snapshot, modelBinding:command.binding};
   activeProviderId=DECISION_MODEL_ID;
  }else if(command.action==='activate'){
   activeProviderId=command.providerId;
  }else if(command.action==='remove'){
   providers=providers.filter(provider=>provider.id!==command.providerId);
   if(activeProviderId===command.providerId)activeProviderId=null;
  }else{
   const provider={id:existing?.id??crypto.randomUUID(),configuration:command.configuration,credentialConfigured:command.credential===undefined?existing?.credentialConfigured??false:!!command.credential};
   if(!providers.length&&!snapshot.modelBinding)activeProviderId=provider.id;
   providers=existing?providers.map(entry=>entry===existing?provider:entry):[...providers,provider];
  }
  snapshot={...snapshot,revision:`r${++count}`,activeProviderId,providers};publish();return structuredClone(snapshot);
 },
 evaluate:async(_id,input,providerId)=>{
  const provider=snapshot.providers.find(entry=>entry.id===(providerId??snapshot.activeProviderId));
  const model=providerId===DECISION_MODEL_ID?snapshot.modelBinding?.model:provider?.configuration.model;
  if(!model)throw new Error('Provider unavailable');
  calls.push(structuredClone(input));
  testedProviders.push(model);
  if(hold){hold=false;await new Promise<void>((done,reject)=>{release=done;rejectTest=reject;});}
  return {state_revision:0,answers:Object.fromEntries(Object.entries(input.questions).map(([name,q])=>[name,q.type==='binary'?{type:'binary',probability:0.9}:q.type==='choice'?{type:'choice',option:Object.keys(q.options)[0],probabilities:null,confidence:null}:{type:'score',value:0.5,probabilities:null,confidence:null}])),usage:{input_tokens:10,output_tokens:null},actual_model:'served-model',elapsed_ms:12};
 },
 cancel:async()=>{rejectTest?.(new Error('Decision operation cancelled'));rejectTest=undefined;},
};
const fixture={calls,testedProviders,get accountReads(){return accountReads;},setLanguagePreference, navigation:'', get snapshot(){return snapshot;},
 setEmpty(value:boolean){empty=value;window.dispatchEvent(new Event('focus'));},
 hold(){hold=true;},release(){release?.();release=undefined;},external(){
 snapshot={...snapshot,revision:`r${++count}`,providers:snapshot.providers.map(provider=>provider.id===snapshot.activeProviderId?{id:provider.id,credentialConfigured:false,configuration:{source:'jev',protocol:'typesafe_systemone',endpoint:'https://api.typesafe.ai/v1/systemone',model:'external-model'}}:provider)};
 publish();
}};
Object.assign(window,{lingxi:{decision:api,providerAccounts},decisionFixture:fixture});
function Fixture() {
  const [dark, setDark] = useState(false);
  const [accounts, setAccounts] = useState(directory);
  publishAccounts = setAccounts;
  const liveBridge = {...bridge, bootstrap:{providerAccountSnapshot:accounts}} as PageContentProps['bridge'];
  Object.assign(fixture, {setDark});
  const t = tokens(dark);
  return <Theme.Provider value={t}>
    <main style={{height:'100vh',overflow:'auto',background:t.windowBg,color:t.text}}>
      <div style={{maxWidth:720,padding:24,margin:'0 auto'}}>
        <h1 style={{fontSize:20,letterSpacing:'-0.02em',margin:'0 0 20px'}}>Decision</h1>
        <Decision bridge={liveBridge} onNavigate={page => {fixture.navigation = page;}} />
      </div>
    </main>
  </Theme.Provider>;
}
createRoot(document.getElementById('root')!).render(<Fixture/>);
