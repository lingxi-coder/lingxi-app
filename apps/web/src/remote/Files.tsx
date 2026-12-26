import { useCallback, useEffect, useRef, useState } from 'react';
import type { FileReceipt } from '@lingxi/bridge-client/remote';
import type { Locale } from '../utils/locale';
import type { RemoteClient } from './remoteClient';

/** Original bytes, independent of the compressed image picker. */
export function Files({ client, session, locale, disabled, attachmentLimitReached = false, onAttach }: {
  client: RemoteClient; session: string; locale: Locale; disabled: boolean; attachmentLimitReached?: boolean; onAttach(file: FileReceipt): void;
}) {
  const zh = locale === 'zh';
  const [files, setFiles] = useState<FileReceipt[]>([]);
  const [next, setNext] = useState<string>();
  const [listing, setListing] = useState(false);
  const [selected, setSelected] = useState<File>();
  const [progress, setProgress] = useState('');
  const [problem, setProblem] = useState('');
  const [busy, setBusy] = useState(false);
  const abort = useRef<AbortController>();
  const input = useRef<HTMLInputElement>(null);
  const generation = useRef(0);
  const list = useCallback(async (after?: string) => {
    const mine = generation.current;
    setListing(true);
    try {
      const page = await client.listFilesPage(session, after);
      if (generation.current !== mine) return;
      setFiles(current => [...new Map([...current, ...page.files].map(file => [file.ref, file])).values()]);
      setNext(page.next);
    } catch (error) {
      if (after && generation.current === mine) setProblem(error instanceof Error ? error.message : String(error));
    } finally {
      if (generation.current === mine) setListing(false);
    }
  }, [client, session]);
  useEffect(() => { setFiles([]); setSelected(undefined); }, [client, session]);
  useEffect(() => {
    ++generation.current;
    setBusy(false);
    setNext(undefined);
    setListing(false);
    if (!disabled) void list();
    return () => { ++generation.current; abort.current?.abort(); abort.current = undefined; };
  }, [list, disabled]);
  const start = () => {
    if (disabled || abort.current) return;
    const controller = new AbortController(); abort.current = controller;
    const mine = generation.current;
    const current = () => generation.current === mine && abort.current === controller;
    setBusy(true); setProblem('');
    return {
      controller, current,
      report: (offset: number, size: number) => {
        if (current() && !controller.signal.aborted) setProgress(`${size ? Math.floor(offset / size * 100) : 100}% · ${offset.toLocaleString()} / ${size.toLocaleString()} B`);
      },
      finish: () => { if (current()) { setBusy(false); abort.current = undefined; } },
    };
  };
  const upload = async (file: File): Promise<void> => {
    const operation = start(); if (!operation) return;
    setProgress(zh ? '校验文件…' : 'Hashing file…'); setSelected(file);
    try {
      const result = await client.uploadFile(session, file, operation.report, operation.controller.signal);
      if (!operation.current() || operation.controller.signal.aborted) return;
      setFiles(current => [...current.filter(f => f.ref !== result.ref), result]); setSelected(undefined); onAttach(result);
    } catch (error) { if (operation.current()) setProblem(error instanceof Error ? error.message : String(error)); }
    finally { operation.finish(); }
  };
  const download = async (file: FileReceipt): Promise<void> => {
    const operation = start(); if (!operation) return;
    setProgress('');
    try {
      const blob = await client.downloadFile(file, operation.report, operation.controller.signal);
      if (!operation.current() || operation.controller.signal.aborted) return;
      const url = URL.createObjectURL(blob);
      const link = document.createElement('a'); link.href = url; link.download = file.name; link.click();
      setTimeout(() => URL.revokeObjectURL(url), 60_000);
    } catch (error) { if (operation.current()) setProblem(error instanceof Error ? error.message : String(error)); }
    finally { operation.finish(); }
  };
  return <div className="rc-file-actions">
    <button type="button" className="rc-attachment-option" disabled={disabled || busy || attachmentLimitReached} onClick={() => input.current?.click()}>{zh ? '上传原文件' : 'Upload file'}</button>
    <input type="file" ref={input} hidden onChange={event => {
      const file = event.target.files?.[0]; event.target.value = ''; if (file) void upload(file);
    }} />
    {busy && abort.current ? <button type="button" onClick={() => abort.current?.abort()}>{zh ? '取消传输' : 'Cancel transfer'}</button> : null}
    {!busy && selected ? <button type="button" disabled={disabled || attachmentLimitReached} onClick={() => void upload(selected)}>{zh ? '重试 / 续传' : 'Retry / resume'}</button> : null}
    {progress ? <p role="status">{progress}</p> : null}
    {problem ? <p role="alert">{problem}</p> : null}
    {files.length > 0 ? <ul>{files.map(file => <li key={file.ref}>
      {file.name} · {file.size.toLocaleString()} B{' '}
      <button type="button" disabled={disabled || busy || attachmentLimitReached} onClick={() => onAttach(file)}>{zh ? '附到消息' : 'Attach'}</button>{' '}
      <button type="button" disabled={disabled || busy} onClick={() => void download(file)}>{zh ? '下载' : 'Download'}</button>
    </li>)}</ul> : null}
    {next && <button type="button" disabled={disabled || listing} onClick={() => void list(next)}>{zh ? '加载更多文件' : 'Load more files'}</button>}
    {attachmentLimitReached ? <p className="rc-note">{zh ? '一条消息最多附加 4 个文件。' : 'A message can include at most 4 files.'}</p> : null}
  </div>;
}
