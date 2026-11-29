// pages/x-saver.tsx
// X(旧Twitter)の投稿URLから、スクリーンショット・本文・添付画像をzipで保存する

import React, { useRef, useState } from 'react';
import Head from 'next/head';
import Link from 'next/link';
import JSZip from 'jszip';
import styles from '@/styles/XSaver.module.css';

type Parsed = { user: string; id: string };
type Tweet = {
  source: string;
  id: string;
  url: string;
  name: string;
  screen: string;
  avatar: string;
  created: string;
  text: string;
  images: string[];
};
type LogLine = { msg: string; cls?: 'ok' | 'ng' };

const URL_RE = /(?:twitter|x|fxtwitter|vxtwitter|fixupx)\.com\/(?:([A-Za-z0-9_]+)|i\/web)\/status(?:es)?\/(\d+)/;

const parseUrl = (u: string): Parsed => {
  const m = u.match(URL_RE);
  if (!m) throw new Error('投稿URLとして認識できません');
  return { user: m[1] || 'i', id: m[2] };
};

const getJson = async (url: string) => {
  const r = await fetch(url, { headers: { Accept: 'application/json' } });
  if (!r.ok) throw new Error('HTTP ' + r.status);
  return r.json();
};

/* eslint-disable @typescript-eslint/no-explicit-any */
const viaFx = async ({ user, id }: Parsed): Promise<Tweet> => {
  const j = await getJson(`https://api.fxtwitter.com/${user}/status/${id}`);
  const t = j.tweet;
  if (!t) throw new Error('tweetなし');
  return {
    source: 'fxtwitter', id,
    url: t.url || `https://x.com/${t.author.screen_name}/status/${id}`,
    name: t.author.name, screen: t.author.screen_name, avatar: t.author.avatar_url,
    created: t.created_at, text: t.text || '',
    images: (t.media?.photos || []).map((p: any) => p.url),
  };
};

const viaVx = async ({ user, id }: Parsed): Promise<Tweet> => {
  const j = await getJson(`https://api.vxtwitter.com/${user}/status/${id}`);
  if (!j || j.text === undefined) throw new Error('tweetなし');
  return {
    source: 'vxtwitter', id,
    url: j.tweetURL || `https://x.com/${j.user_screen_name}/status/${id}`,
    name: j.user_name, screen: j.user_screen_name, avatar: j.user_profile_image_url,
    created: j.date, text: j.text || '',
    images: (j.media_extended || []).filter((m: any) => m.type === 'image').map((m: any) => m.url),
  };
};

const synToken = (id: string) => {
  const n = (Number(id) / 1e15) * Math.PI;
  return n.toString(36).replace(/(0+|\.)/g, '');
};

const viaSyn = async ({ id }: Parsed): Promise<Tweet> => {
  const j = await getJson(
    `https://cdn.syndication.twimg.com/tweet-result?id=${id}&lang=ja&token=${synToken(id)}`
  );
  if (!j || !j.text) throw new Error('取得不可(削除/非公開の可能性)');
  let text: string = j.text;
  (j.entities?.urls || []).forEach((u: any) => { text = text.split(u.url).join(u.expanded_url || u.url); });
  (j.mediaDetails || []).forEach((m: any) => { if (m.url) text = text.split(m.url).join(''); });
  return {
    source: 'syndication', id,
    url: `https://x.com/${j.user.screen_name}/status/${id}`,
    name: j.user.name, screen: j.user.screen_name,
    avatar: (j.user.profile_image_url_https || '').replace('_normal', '_200x200'),
    created: j.created_at, text: text.trim(),
    images: (j.photos || []).map((p: any) => p.url),
  };
};
/* eslint-enable @typescript-eslint/no-explicit-any */

const fetchTweet = async (p: Parsed): Promise<Tweet> => {
  const errs: string[] = [];
  const methods: [string, (p: Parsed) => Promise<Tweet>][] = [
    ['fxtwitter', viaFx], ['vxtwitter', viaVx], ['syndication', viaSyn],
  ];
  for (const [name, fn] of methods) {
    try { return await fn(p); } catch (e) { errs.push(`${name}: ${(e as Error).message}`); }
  }
  throw new Error('全ての取得方法に失敗\n   ' + errs.join('\n   '));
};

const origUrl = (u: string) => {
  try {
    const x = new URL(u);
    if (x.hostname !== 'pbs.twimg.com') return u;
    const m = x.pathname.match(/\.(jpg|jpeg|png|webp)$/i);
    if (m && m.index !== undefined && !x.searchParams.has('format')) {
      x.searchParams.set('format', m[1].toLowerCase());
      x.pathname = x.pathname.slice(0, m.index);
    }
    x.searchParams.set('name', 'orig');
    return x.toString();
  } catch { return u; }
};

const getBlob = async (u: string) => {
  const r = await fetch(u);
  if (!r.ok) throw new Error('HTTP ' + r.status);
  return r.blob();
};
const getImageBlob = async (u: string) => {
  try { return await getBlob(origUrl(u)); } catch { return await getBlob(u); }
};
const extOf = (b: Blob) =>
  ({ 'image/png': 'png', 'image/webp': 'webp', 'image/gif': 'gif' } as Record<string, string>)[b.type] || 'jpg';
const toDataUrl = (blob: Blob) =>
  new Promise<string>((res, rej) => {
    const fr = new FileReader();
    fr.onload = () => res(fr.result as string);
    fr.onerror = rej;
    fr.readAsDataURL(blob);
  });

const esc = (s: string) =>
  s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c] as string));

const fmtDate = (s: string) => {
  const d = new Date(s);
  if (isNaN(d.getTime())) return s || '';
  return d.toLocaleString('ja-JP', {
    timeZone: 'Asia/Tokyo', year: 'numeric', month: 'numeric', day: 'numeric',
    hour: '2-digit', minute: '2-digit',
  }) + ' (JST)';
};

const safe = (s: string) => String(s).replace(/[^\w-]/g, '_');

const XSaver: React.FC = () => {
  const [urls, setUrls] = useState('');
  const [makeShot, setMakeShot] = useState(true);
  const [running, setRunning] = useState(false);
  const [progress, setProgress] = useState({ value: 0, max: 1 });
  const [logs, setLogs] = useState<LogLine[]>([]);
  const stageRef = useRef<HTMLDivElement>(null);

  const addLog = (msg: string, cls?: 'ok' | 'ng') => setLogs((l) => [...l, { msg, cls }]);

  // 投稿カードを再描画してPNG化
  const renderShot = async (tw: Tweet, imgDataUrls: string[], avatarDataUrl: string | null) => {
    const stage = stageRef.current;
    if (!stage) throw new Error('stage未初期化');
    const html2canvas = (await import('html2canvas')).default;
    const grid = imgDataUrls.length === 1 ? '1fr' : '1fr 1fr';
    const imgs = imgDataUrls.map((u) =>
      `<img src="${u}" style="width:100%;${imgDataUrls.length === 1 ? '' : 'height:200px;object-fit:cover;'}display:block;border-radius:4px">`
    ).join('');
    const av = avatarDataUrl
      ? `<img src="${avatarDataUrl}" style="width:48px;height:48px;border-radius:50%;display:block">`
      : `<div style="width:48px;height:48px;border-radius:50%;background:#cfd9de;color:#fff;font-weight:700;font-size:22px;text-align:center;line-height:48px">${esc((tw.name || '?')[0])}</div>`;
    stage.innerHTML = `
      <div id="x-saver-card" style="width:600px;background:#fff;color:#0f1419;padding:16px 20px;
        font-family:-apple-system,BlinkMacSystemFont,'Hiragino Sans','Yu Gothic UI','Meiryo',sans-serif">
        <div style="display:flex;gap:12px;align-items:center">
          ${av}
          <div style="line-height:1.3">
            <div style="font-weight:700;font-size:16px">${esc(tw.name || '')}</div>
            <div style="color:#536471;font-size:14px">@${esc(tw.screen || '')}</div>
          </div>
        </div>
        <div style="margin-top:12px;font-size:17px;line-height:1.55;white-space:pre-wrap;word-break:break-word">${esc(tw.text)}</div>
        ${imgs ? `<div style="display:grid;grid-template-columns:${grid};gap:2px;margin-top:12px;border-radius:14px;overflow:hidden;border:1px solid #cfd9de">${imgs}</div>` : ''}
        <div style="margin-top:12px;color:#536471;font-size:14px;padding-bottom:12px;border-bottom:1px solid #eff3f4">${esc(fmtDate(tw.created))}</div>
        <div style="margin-top:10px;color:#536471;font-size:12px;word-break:break-all">${esc(tw.url)}</div>
      </div>`;
    const card = stage.querySelector('#x-saver-card') as HTMLElement;
    await Promise.all(Array.from(card.querySelectorAll('img')).map((i) => i.decode().catch(() => {})));
    const canvas = await html2canvas(card, { scale: 2, backgroundColor: '#ffffff', logging: false });
    stage.innerHTML = '';
    return new Promise<Blob>((res, rej) =>
      canvas.toBlob((b) => (b ? res(b) : rej(new Error('PNG変換失敗'))), 'image/png')
    );
  };

  const run = async () => {
    const lines = urls.split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !l.startsWith('#'));
    setLogs([]);
    if (!lines.length) { addLog('URLを入力してください', 'ng'); return; }
    setRunning(true);
    setProgress({ value: 0, max: lines.length });

    const zip = new JSZip();
    const failures: string[] = [];
    let n = 0;
    for (const line of lines) {
      n++;
      try {
        const p = parseUrl(line);
        addLog(`[${n}/${lines.length}] 取得中: ${line}`);
        const tw = await fetchTweet(p);
        const dir = zip.folder(`${String(n).padStart(2, '0')}_${safe(tw.screen)}_${tw.id}`)!;

        dir.file(
          'text.txt',
          `投稿者: ${tw.name} (@${tw.screen})\n日時: ${fmtDate(tw.created)}\nURL: ${tw.url}\n${'-'.repeat(40)}\n${tw.text}\n`
        );

        const blobs: Blob[] = [];
        for (let i = 0; i < tw.images.length; i++) {
          try {
            const b = await getImageBlob(tw.images[i]);
            blobs.push(b);
            dir.file(`img_${String(i + 1).padStart(2, '0')}.${extOf(b)}`, b);
          } catch (e) {
            failures.push(`${line}\n  画像${i + 1}取得失敗: ${(e as Error).message}`);
            addLog(`   画像${i + 1}の取得に失敗: ${(e as Error).message}`, 'ng');
          }
        }

        if (makeShot) {
          try {
            const dataUrls = await Promise.all(blobs.map(toDataUrl));
            let av: string | null = null;
            try { av = await toDataUrl(await getBlob(tw.avatar)); } catch { /* アバターなしで続行 */ }
            dir.file('screenshot.png', await renderShot(tw, dataUrls, av));
          } catch (e) {
            failures.push(`${line}\n  スクリーンショット失敗: ${(e as Error).message}`);
            addLog(`   スクリーンショット失敗: ${(e as Error).message}`, 'ng');
          }
        }
        addLog(`   OK: 画像${blobs.length}枚 (via ${tw.source})`, 'ok');
      } catch (e) {
        failures.push(`${line}\n  ${(e as Error).message}`);
        addLog(`   NG: ${(e as Error).message}`, 'ng');
      }
      setProgress({ value: n, max: lines.length });
    }

    if (failures.length) zip.file('_errors.txt', failures.join('\n\n') + '\n');
    if (Object.keys(zip.files).length === 0) {
      addLog('保存できるデータがありませんでした', 'ng');
      setRunning(false);
      return;
    }
    addLog('zipを作成中…');
    const blob = await zip.generateAsync({ type: 'blob', compression: 'DEFLATE' });
    const a = document.createElement('a');
    const ts = new Date().toISOString().slice(0, 19).replace(/[-:T]/g, '');
    a.href = URL.createObjectURL(blob);
    a.download = `x_posts_${ts}.zip`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    addLog(`完了: ${a.download} (${(blob.size / 1024 / 1024).toFixed(2)} MB)`, 'ok');
    setRunning(false);
  };

  return (
    <>
      <Head>
        <title>X投稿保存ツール</title>
      </Head>
      <main className={styles.container}>
        <Link href="/" className={styles.back}>← トップへ戻る</Link>
        <h1 className={styles.title}>X投稿保存ツール</h1>
        <p className={styles.sub}>
          投稿URLを1行ずつ貼り付けて実行すると、URLごとのフォルダ（スクリーンショット・本文・添付画像）をまとめた1つのzipをダウンロードします。動画は対象外です。
        </p>
        <textarea
          className={styles.textarea}
          value={urls}
          onChange={(e) => setUrls(e.target.value)}
          placeholder={'https://x.com/ユーザー名/status/1234567890\nhttps://twitter.com/ユーザー名/status/9876543210'}
        />
        <div className={styles.row}>
          <button className={styles.button} onClick={run} disabled={running}>
            取得してzipを作成
          </button>
          {running && <progress className={styles.progress} value={progress.value} max={progress.max} />}
          <label className={styles.label}>
            <input type="checkbox" checked={makeShot} onChange={(e) => setMakeShot(e.target.checked)} />{' '}
            投稿画面のスクリーンショットを作る
          </label>
        </div>
        <div className={styles.log}>
          {logs.length === 0
            ? 'ここに進行状況が表示されます。'
            : logs.map((l, i) => (
                <div key={i} className={l.cls ? styles[l.cls] : undefined}>{l.msg}</div>
              ))}
        </div>
        <div ref={stageRef} className={styles.stage} />
      </main>
    </>
  );
};

export default XSaver;
