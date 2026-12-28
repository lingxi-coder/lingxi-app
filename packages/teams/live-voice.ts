import { CaptureCleanupRequired, openCallMicrophone } from './call-microphone';
import type { CallMicrophone } from './direct-voice';

type Body = Record<string,unknown>;
export interface LiveWire {
  request(command: Body): Promise<unknown>;
  listen(listener: (packet: unknown) => void, disconnected?: () => void): () => void;
}
export interface Offer { model:string; from?:string; stamp:string }
export interface LiveState {
  phase: 'connecting'|'listening'|'capturing'|'speaking'|'stopping'|'ended'|'unconfirmed';
  muted: boolean;
  duplex: boolean;
  offer?: { device:string; request:string };
  issue?: 'permission'|'disconnected'|'stop';
  accountIssue?: 'quota_exhausted' | 'rate_limited' | 'needs_auth';
}

function encode(b: Int16Array) {
  return btoa(String.fromCharCode(...new Uint8Array(b.buffer,b.byteOffset,b.byteLength)));
}

export class LiveBotCall {
  private readonly ticket = crypto.randomUUID();
  private readonly lifetime = new AbortController();
  private state: LiveState = { phase:'connecting', muted:false, duplex:false };
  private mic?: CallMicrophone;
  private opening?: Promise<void>;
  private speaker?: AudioContext;
  private readonly queued = new Set<AudioBufferSourceNode>();
  private next = 0;
  private seq = 0;
  private epoch?: number;
  private out = 0;
  private done?: number;
  private voiceFrames = 0;
  private pending = 0;
  private readonly block = new Int16Array(1280);
  private used = 0;
  private unwatch?: () => void;
  private clock?: ReturnType<typeof setInterval>;
  private began = 0;
  private lastAck = 0;
  private ending = false;
  private minimized = false;
  get started() { return this.began > 0; }
  private closing?: Promise<void>;

  constructor(private readonly wire: LiveWire, private readonly update: (state:LiveState)=>void,
    private readonly open = openCallMicrophone, private readonly makeSpeaker = () => new AudioContext()) {}
  private patch(change: Partial<LiveState>) {
    this.state={...this.state,...change};
    this.update(this.state);
  }
  private async request(action: string, fields: Body = {}) {
    return await this.wire.request({ action, ticket:this.ticket, ...fields }) as Body;
  }
  async probe(): Promise<Offer | undefined> {
    const reply=await this.request('probe');
    if (typeof reply?.model === 'string' && typeof reply.stamp === 'string') return {
      model:reply.model, stamp:reply.stamp, ...(typeof reply.from === 'string' && {from:reply.from}),
    };
  }
  async start(offer: Offer) {
    if (this.began || this.ending) return;
    this.began=this.lastAck=performance.now();
    this.patch({phase:'connecting'});
    this.unwatch=this.wire.listen(packet => {
      const event=packet as Body;
      if (event?.ticket!==this.ticket || this.ending) return;
      try { this.receive(event); } catch { void this.stop('disconnected'); }
    }, () => void this.stop('disconnected'));
    try {
      // Unlock only the output context on the user gesture. The microphone
      // remains closed until the host confirms ownership and model identity.
      this.clock=setInterval(() => {
        if (this.ending) return;
        if (!this.epoch) {
          if (performance.now()-this.began > (offer.from ? 24000 : 60000)) void this.stop('disconnected');
          return;
        }
        if (performance.now()-this.lastAck>12000) { void this.stop('disconnected'); return; }
        void this.request('beat').then(() => { this.lastAck=performance.now(); }, () => this.stop('disconnected'));
      },4000);
      this.speaker=this.makeSpeaker();
      await this.speaker.resume();
      if (this.ending) return;
      const response = await this.request(offer.from ? 'take':'start',{stamp:offer.stamp});
      if (this.ending) return;
      if (!response?.accepted) throw new Error('DENIED');
    } catch { void this.stop('permission'); }
  }
  private receive(event: Body) {
    if (event.type==='closed') {
      const code = event.reasonCode;
      if (code === 'quota_exhausted' || code === 'rate_limited' || code === 'needs_auth') {
        // Keep the actionable reason visible through delayed close or a retry.
        this.patch({accountIssue:code});
        void this.stop();
      } else {
        void this.stop('disconnected');
      }
      return;
    }
    if (event.type==='ready' && !this.epoch && Number.isSafeInteger(event.epoch)) {
      this.epoch=Number(event.epoch);
      this.lastAck=performance.now();
      this.opening=this.open(this.lifetime.signal, pcm=>this.feed(pcm), ()=>void this.stop('disconnected')).then(async mic=>{
        this.mic=mic;
        if (this.ending) return;
        mic.mute(Boolean(event.muted));
        this.patch({phase:'listening',muted:Boolean(event.muted),duplex:mic.duplex});
      }).catch(error => {
        if (error instanceof CaptureCleanupRequired) this.mic = error.capture;
        throw error;
      });
      void this.opening.catch(()=>this.stop('permission'));
    } else if (event.type==='offer' && typeof event.device==='string' && typeof event.request==='string') {
      this.patch({offer:{device:event.device,request:event.request}});
    } else if (event.type==='withdrawn') this.patch({offer:undefined});
    else if (event.type==='cut') { this.cut(); this.out=Number(event.out); }
    else if (event.type==='audio' && this.mic && this.epoch) {
      const context=this.speaker;
      if (!context || typeof event.pcm!=='string' || event.pcm.length>24000 || !Number.isInteger(event.rate) ||
          Number(event.rate)<8000 || Number(event.rate)>48000 || this.next-context.currentTime>10) throw new Error('OUTPUT');
      if (Number(event.out)<this.out) return;
      if (this.minimized) { this.interrupt(); return; }
      const data=Uint8Array.from(atob(event.pcm),c=>c.charCodeAt(0));
      const pcm=new Int16Array(data.buffer);
      const buffer=context.createBuffer(1,pcm.length,Number(event.rate));
      const samples=buffer.getChannelData(0);
      for (let i=0;i<pcm.length;i++) samples[i]=pcm[i]!/32768;
      pcm.fill(0);
      const node=context.createBufferSource();
      node.buffer=buffer;
      node.connect(context.destination);
      this.queued.add(node);
      node.onended=()=>{ this.queued.delete(node); node.disconnect(); this.drained(); };
      const start=Math.max(this.next,context.currentTime);
      this.next=start+buffer.duration;
      node.start(start);
      this.out=Number(event.out);
      if (!this.state.duplex) this.mic.mute(true);
      this.patch({phase:'speaking'});
    } else if (event.type==='done' && Number(event.out)>=this.out) {
      this.done=Number(event.out); this.drained();
    }
  }
  private drained() {
    if (this.ending || this.queued.size || this.done===undefined) return;
    const out=this.done;
    this.done=undefined;
    if (!this.state.duplex) this.mic?.mute(this.state.muted);
    this.patch({phase:'listening'});
    this.send('played',{out});
  }
  private cut() {
    for (const node of this.queued) {
      node.onended=null;
      try { node.stop(); } catch { /* already drained */ }
      node.disconnect();
    }
    this.queued.clear();
    this.done=undefined;
    this.next=0;
    this.voiceFrames=0;
    if (!this.ending && this.mic) {
      if (!this.state.duplex) this.mic.mute(this.state.muted);
      this.patch({phase:'listening'});
    }
  }
  private send(action:string, body:Body={}) {
    if (!this.epoch || this.ending) return;
    if (this.pending>=8) { void this.stop('disconnected'); return; }
    this.pending++;
    void this.request(action,{...body,epoch:this.epoch}).catch(()=>this.stop('disconnected')).finally(()=>this.pending--);
  }
  private feed(data:Int16Array) {
    if (this.ending || !this.mic || this.state.muted || data.length!==320) return;
    if (this.state.phase==='speaking') {
      if (!this.state.duplex) return;
      let energy=0;
      for (const v of data) energy+=v*v;
      this.voiceFrames=energy>650*650*320 ? this.voiceFrames+1 : 0;
      if (this.voiceFrames>=4) this.interrupt();
    }
    this.block.set(data,this.used);
    this.used+=data.length;
    if (this.used===this.block.length) {
      this.send('input',{seq:this.seq++,pcm:encode(this.block)});
      this.used=0;
      this.block.fill(0);
    }
  }
  showChat(value:boolean) {
    if (this.ending || !this.mic) return;
    this.minimized=value;
    if (value) {
      this.mute(true);
      if (this.state.phase==='speaking') this.interrupt();
    }
  }
  mute(value:boolean) {
    if (this.ending || !this.mic || (this.minimized && !value)) return;
    this.block.fill(0); this.used=this.voiceFrames=0;
    this.mic.mute(value || (!this.state.duplex && this.state.phase==='speaking'));
    this.patch({muted:value});
    this.send('mute',{muted:value});
  }
  interrupt() {
    if (this.ending) return;
    this.cut(); this.out++;
    this.send('interrupt');
  }
  async stop(issue?: LiveState['issue'], transfer?:string) {
    if (this.ending && this.state.phase!=='unconfirmed') return;
    this.ending=true;
    if (this.closing) return this.closing;
    this.patch({phase:'stopping', muted:true, issue, offer:undefined});
    clearInterval(this.clock);
    this.unwatch?.();
    this.lifetime.abort();
    this.block.fill(0);
    this.cut();
    let timeout: ReturnType<typeof setTimeout> | undefined;
    const release=async()=>{
      await this.opening?.catch(()=>{});
      await Promise.all([this.mic?.close(), this.speaker?.state==='closed' ? undefined : this.speaker?.close()]);
      if (this.speaker && this.speaker.state!=='closed') throw new Error('PLAYBACK_OPEN');
      this.mic=undefined;
      const receipt={captureClosed:true,playbackClosed:true};
      const response=transfer ? await this.request('release',{...receipt,request:transfer}) : await this.request('end',receipt);
      if (response?.closed!==true) throw new Error('NOT_CONFIRMED');
    };
    // A deadline ends observation only. Late confirmation belongs to this
    // exact transfer, and a retry must not re-close the same microphone.
    const closed = release().then(
      () => this.patch({phase:'ended',issue:undefined}),
      () => this.patch({phase:'unconfirmed',issue:'stop'}),
    ).finally(() => {
      clearTimeout(timeout);
      this.closing = undefined;
    });
    const observed = Promise.race([closed, new Promise<void>(resolve => {
      timeout = setTimeout(() => {
        this.patch({phase:'unconfirmed',issue:'stop'});
        resolve();
      }, 6500);
    })]);
    this.closing = observed;
    await observed;
  }
}
