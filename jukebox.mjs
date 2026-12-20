// MULTIVERSE JUKEBOX - TEBHOS müzik botu
// Node.js 22+, @livekit/rtc-node ve ffmpeg-static paketleriyle çalışır.
// Token'ı bu dosyaya YAZMA. JUKEBOX_BOT_TOKEN adlı ortam değişkenine koy.
import http from 'node:http';
import { spawn, spawnSync } from 'node:child_process';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const TOKEN = (process.env.JUKEBOX_BOT_TOKEN || '').trim().replace(/^Bot\s+/i, '');
const KOK = process.env.TEBHOS_API || 'https://api.tebhos.com';
const AUDIUS = process.env.JUKEBOX_AUDIUS || 'https://api.audius.co/v1';
const RADYO = process.env.JUKEBOX_RADYO || 'https://de1.api.radio-browser.info/json';
const AUDIUS_ANAHTAR = (process.env.AUDIUS_API_KEY || '').trim();
const BEKLE_BOS = Number(process.env.JUKEBOX_BOS_SN || 180) * 1000; // yalnız ya da boş kalınca ayrılma süresi
const UA = 'MultiverseJukebox/1.0';
const HIZ = 48000, KANAL = 2, ORNEK = 960, KARE = ORNEK * KANAL * 2; // 20 ms'lik ses karesi

/* ───────────── Yardımcılar ───────────── */
const bekle = ms => new Promise(r => setTimeout(r, ms));
const rnd = n => Math.floor(Math.random() * n);
const sec = a => a[rnd(a.length)];
const karistir = a => { for (let i = a.length - 1; i > 0; i--) { const j = rnd(i + 1); [a[i], a[j]] = [a[j], a[i]]; } return a; };
const HARF = { ı: 'i', ş: 's', ğ: 'g', ü: 'u', ö: 'o', ç: 'c', â: 'a', î: 'i', û: 'u' };
const sade = s => String(s).toLocaleLowerCase('tr').replace(/[ışğüöçâîû]/g, c => HARF[c]);
const kisi = id => `<@${id}>`;
const kisalt = (t, n) => { t = String(t || '').replace(/_/g, ' ').replace(/[`*~|<>\[\]]/g, '').replace(/\s+/g, ' ').trim(); return t.length > n ? t.slice(0, n - 1) + '…' : t; };
const dk = sn => { sn = Math.max(0, Math.round(sn)); const s = Math.floor(sn / 3600), d = Math.floor(sn / 60) % 60, k = String(sn % 60).padStart(2, '0'); return s ? `${s}:${String(d).padStart(2, '0')}:${k}` : `${d}:${k}`; };
class Uyari extends Error {}
const dur = m => { throw new Uyari(m); };

/* ───────────── TEBHOS HTTP API ───────────── */
class ApiHata extends Error { constructor(s, k, m) { super(`${s} ${k} ${m || ''}`); this.durum = s; this.kod = k; } }
async function api(yontem, yol, govde) {
  for (let deneme = 0; ; deneme++) {
    let r;
    try { r = await fetch(`${KOK}/v1${yol}`, { method: yontem, headers: { Authorization: `Bot ${TOKEN}`, ...(govde && { 'Content-Type': 'application/json' }) }, body: govde && JSON.stringify(govde), signal: AbortSignal.timeout(20000) }); }
    catch (e) { if (yontem === 'GET' && deneme < 3) { await bekle(1000 * (deneme + 1)); continue; } throw new ApiHata(0, 'BAGLANTI', e.message); }
    const metin = await r.text(); let veri = null; try { veri = metin ? JSON.parse(metin) : null; } catch {}
    if (r.ok) return veri;
    if (r.status === 429 && deneme < 5) { await bekle((Number(veri?.retry_after ?? r.headers.get('retry-after')) || 1) * 1000 + 100); continue; }
    throw new ApiHata(r.status, veri?.code || 'HATA', veri?.message);
  }
}
const RENK = 0x8b5cf6;
const yolla = (k, t, yanit) => api('POST', `/channels/${k}/messages`, { content: String(t).slice(0, 3900), allowed_mentions: { replied_user: !!yanit }, ...(yanit && { message_reference: { message_id: yanit } }) });
const kutu = (k, title, description) => api('POST', `/channels/${k}/messages`, { embeds: [{ title, description: description.slice(0, 4000), color: RENK }], allowed_mentions: {} }).catch(e => { if (e.durum === 400 || e.durum === 403) return yolla(k, `**${title}**\n${description}`); throw e; });

/* ───────────── Sunucu ve ses durumu ───────────── */
const Y = { ADMIN: 1n << 3n, KANAL: 1n << 4n, SUNUCU: 1n << 5n, MESAJ: 1n << 13n };
const sunucular = new Map(), sesler = new Map(); // sesler: sunucu -> Map(kişi -> { k, bot })
let BEN = null;
async function sunucuAl(id) {
  if (sunucular.has(id)) return sunucular.get(id);
  const [g, r] = await Promise.all([api('GET', `/guilds/${id}`), api('GET', `/guilds/${id}/roles`)]); const s = { id, sahip: g.owner_id, roller: new Map(r.map(a => [a.id, a])) }; sunucular.set(id, s); return s;
}
const sesAl = sid => { if (!sesler.has(sid)) sesler.set(sid, new Map()); return sesler.get(sid); };
const dinleyen = (sid, k) => [...sesAl(sid)].filter(([id, v]) => v.k === k && !v.bot && id !== BEN.id).map(a => a[0]);
// "DJ" adlı rol varsa ya da kişi yetkiliyse tam denetim; yoksa oylama gerekir.
function djMi(s, uid, roller = []) {
  if (uid === s.sahip) return true; let y = BigInt(s.roller.get(s.id)?.permissions ?? 0);
  for (const r of roller) { const a = s.roller.get(r); if (!a) continue; if (sade(a.name).trim() === 'dj') return true; y |= BigInt(a.permissions ?? 0); }
  return !!(y & (Y.ADMIN | Y.KANAL | Y.SUNUCU | Y.MESAJ));
}

/* ───────────── Müzik kaynakları ───────────── */
async function disVeri(u, baslik = {}) { const r = await fetch(u, { headers: { 'User-Agent': UA, Accept: 'application/json', ...baslik }, signal: AbortSignal.timeout(15000) }); if (!r.ok) throw Error(`${new URL(u).host} ${r.status}`); return r.json(); }
const audius = async (yol, p = {}) => { const u = new URL(AUDIUS + yol); for (const k in p) u.searchParams.set(k, p[k]); u.searchParams.set('app_name', 'MultiverseJukebox'); return (await disVeri(u, AUDIUS_ANAHTAR ? { 'x-api-key': AUDIUS_ANAHTAR } : {})).data; };
// Audius'un bildirdiği yedek sunucular, ilki cevap vermezse denenir
function yedekler(m) { try { const u = new URL(m.url); return [u.href, ...(m.mirrors || []).map(h => { const y = new URL(h); return `${y.origin}${u.pathname}${u.search}`; })].filter(a => a.startsWith('https://')).slice(0, 4); } catch { return []; } }
const audiusParca = t => t && t.is_streamable !== false && !t.is_stream_gated && !t.is_delete && t.duration > 0 && t.duration < 14400
  ? { tur: 'audius', id: t.id, ad: kisalt(t.title, 90), kim: kisalt(t.user?.name, 50), sure: t.duration, yedek: yedekler(t.stream) } : null;
const audiusAra = async (q, n = 5) => (await audius('/tracks/search', { query: q }) || []).map(audiusParca).filter(Boolean).slice(0, n);
async function audiusLink(l) { const d = await audius('/resolve', { url: l }); const p = (Array.isArray(d) ? d.flatMap(a => a.tracks || [a]) : [d]).map(audiusParca).filter(Boolean); return p; }
async function radyoAra(q, n = 5) {
  const l = await disVeri(`${RADYO}/stations/search?name=${encodeURIComponent(q)}&order=clickcount&reverse=true&hidebroken=true&limit=20`);
  const ad = new Set(); return l.filter(r => /^https?:\/\//.test(r.url_resolved) && !r.hls && !/\.(m3u8?|pls)(\?|$)/i.test(r.url_resolved) && !ad.has(sade(r.name)) && ad.add(sade(r.name))).slice(0, n).map(r => ({ tur: 'radyo', id: r.stationuuid, ad: kisalt(r.name, 90), kim: r.countrycode ? `Radyo (${r.countrycode})` : 'Radyo', sure: 0, url: r.url_resolved }));
}
// YouTube ve Spotify linkinin yalnızca adını (resmî oEmbed ile) öğrenir; sesi oradan çekmez, Audius'ta arar.
const LINK = [[/^https?:\/\/((www|m|music)\.)?(youtube\.com\/(watch|shorts|live)|youtu\.be\/)/i, 'https://www.youtube.com/oembed?format=json&url='], [/^https?:\/\/open\.spotify\.com\/(intl-\w+\/)?track\//i, 'https://open.spotify.com/oembed?url=']];
const adTemizle = t => String(t || '').replace(/\([^)]*\)|\[[^\]]*\]/g, ' ').replace(/\b(official|video|audio|lyrics?|clip|klip|resmi|music|hd|4k|prod|feat|ft)\b\.?/gi, ' ').replace(/[|•·"“”]/g, ' ').replace(/\s+/g, ' ').trim();
const sozcukler = t => [...new Set(sade(adTemizle(t)).split(/[^a-z0-9]+/).filter(k => k.length > 1))];
// İstenen sözcüklerin ne kadarı bulunan parçada geçiyor (0-1)
function benzerlik(istenen, p) { const a = sozcukler(istenen), b = new Set(sozcukler(`${p.ad} ${p.kim}`)); return a.length ? a.filter(k => b.has(k)).length / a.length : 0; }
async function linkAdi(l) {
  const e = LINK.find(a => a[0].test(l)); if (!e) return null; const d = await disVeri(e[1] + encodeURIComponent(l)), b = adTemizle(d.title), k = /youtube/.test(e[1]) ? String(d.author_name || '').replace(/ - Topic$|VEVO$/i, '').trim() : '';
  return b ? (k && !b.includes('-') && !sade(b).includes(sade(k)) ? `${k} ${b}` : b) : null;
}
async function bul(q) { const l = await audiusAra(q, 10); return l.map((p, i) => [p, benzerlik(q, p) - i * 0.001]).sort((a, b) => b[1] - a[1]); }
const parcaAdresi = p => { if (p.tur !== 'audius') return p.url; const u = new URL(`${AUDIUS}/tracks/${p.id}/stream`); u.searchParams.set('app_name', 'MultiverseJukebox'); return u.href; };
const KAYNAK = { audius: 'Audius', radyo: 'Canlı radyo', dosya: 'Yüklenen dosya' };

// Evrenler: seçilince o türden şarkılar durmadan gelir
const EVREN = {
  ruya: { ad: '🌙 Rüya Evreni', ac: 'lofi, sakin', t: 'Lo-Fi', q: 'lofi chill' }, neon: { ad: '🌆 Neon Evreni', ac: 'synthwave, gece sürüşü', q: 'synthwave' },
  galaksi: { ad: '🌌 Galaksi Evreni', ac: 'uzay ve ambient', t: 'Ambient', q: 'space ambient' }, arena: { ad: '🎸 Arena Evreni', ac: 'rock', t: 'Rock', q: 'rock' },
  sokak: { ad: '🎤 Sokak Evreni', ac: 'hip-hop, rap', t: 'Hip-Hop/Rap', q: 'hip hop' }, piksel: { ad: '👾 Piksel Evreni', ac: 'oyun müziği', q: 'chiptune' },
  firtina: { ad: '⚡ Fırtına Evreni', ac: 'elektronik, dans', t: 'Electronic', q: 'edm' }, anadolu: { ad: '🪕 Anadolu Evreni', ac: 'Türkçe ve Anadolu ezgileri', q: 'anatolian' }, saray: { ad: '🎻 Saray Evreni', ac: 'klasik', t: 'Classical', q: 'classical piano' },
};
async function evrenDoldur(o) {
  const e = EVREN[o.evren], l = []; if (!e) return false;
  if (e.t) l.push(...(await audius('/tracks/trending', { genre: e.t, time: 'month' }).catch(() => []) || []).map(audiusParca).filter(Boolean));
  if (l.length < 10) l.push(...await audiusAra(e.q, 40).catch(() => []));
  let y = l.filter(p => p.sure < 900 && !o.gecmis.includes(p.id)); if (!y.length) { o.gecmis = []; y = l.filter(p => p.sure < 900); }
  o.sira.push(...karistir(y).slice(0, 5).map(p => ({ ...p, evren: true }))); return y.length > 0;
}

/* ───────────── Efektler ───────────── */
const EFEKT = {
  bas: { ad: '🔊 Bas', f: 'bass=g=8,alimiter=limit=0.9' }, nightcore: { ad: '🐿️ Nightcore', f: 'aresample=48000,asetrate=60000,aresample=48000', hiz: 1.25 },
  yavas: { ad: '🌊 Yavaş', f: 'aresample=48000,asetrate=41000,aresample=48000,aecho=0.8:0.7:60:0.25', hiz: 41 / 48 }, uzay: { ad: '🛸 Uzay', f: 'aecho=0.8:0.8:500|900:0.3|0.2' }, donen: { ad: '🌀 Dönen', f: 'apulsator=hz=0.1' },
};

/* ───────────── Ses bağlantısı (LiveKit) ───────────── */
let rtc = null, FFMPEG = process.env.FFMPEG || 'ffmpeg', rtcHata = null;
try { rtc = await import(process.env.JUKEBOX_RTC || '@livekit/rtc-node'); } catch (e) { rtcHata = e.message; }
// Ses çözücüyü sırayla dene, gerçekten çalışan ilkini kullan
let ffmpegVar = false;
for (const al of process.env.FFMPEG ? [() => FFMPEG] : [async () => (await import('ffmpeg-static')).default, async () => (await import('@ffmpeg-installer/ffmpeg')).default.path, () => 'ffmpeg']) {
  try { const y = await al(); if (y && spawnSync(y, ['-version'], { timeout: 20000 }).status === 0) { FFMPEG = y; ffmpegVar = true; break; } } catch {}
}
const oynaticilar = new Map(), izinBekleyen = new Map(); // sunucu -> { cozum, red }

function sesIzni(sid, kanal, baglanti) {
  return new Promise((ok, red) => {
    izinBekleyen.get(sid)?.red(new Uyari('Başka bir odaya geçiyorum.'));
    const son = f => v => { clearTimeout(z); if (izinBekleyen.get(sid) === b) izinBekleyen.delete(sid); f(v); }, b = { cozum: son(ok), red: son(red) };
    const z = setTimeout(() => b.red(new Uyari('Odaya giremedim. Odaya **Bağlan** ve **Konuş** iznim var mı, bakar mısınız?')), 15000); izinBekleyen.set(sid, b);
    gonder(4, { guild_id: sid, channel_id: kanal, ...(baglanti && { connection_id: baglanti }), self_mute: false, self_deaf: false });
  });
}
async function odaKapat(o) { const { oda, kaynak } = o; o.oda = o.kaynak = null; if (kaynak) try { kaynak.clearQueue(); } catch {} if (oda) { oda.bilerek = true; await oda.disconnect().catch(() => {}); } if (kaynak) await kaynak.close?.().catch(() => {}); }
async function odaBaglan(o, izin) {
  if (!izin.endpoint || !izin.token) throw new Uyari('Bu oda botların ses göndermesine uygun değil.');
  o.baglanti = izin.connection_id; o.k = izin.channel_id; await odaKapat(o);
  const oda = new rtc.Room(), kaynak = new rtc.AudioSource(HIZ, KANAL, 400);
  const ayar = { autoSubscribe: false, dynacast: false };
  if (izin.e2ee_key) ayar.encryption = { keyProviderOptions: { sharedKey: new TextEncoder().encode(izin.e2ee_key) } };
  oda.on('disconnected', () => { if (!oda.bilerek && o.oda === oda && oynaticilar.get(o.sid) === o) { o.oda = o.kaynak = null; yenidenBaglan(o).catch(e => console.error('Ses:', e.message)); } });
  await oda.connect(izin.endpoint, izin.token, ayar);
  const iz = rtc.LocalAudioTrack.createAudioTrack('jukebox', kaynak), s = new rtc.TrackPublishOptions(); s.source = rtc.TrackSource.SOURCE_MICROPHONE; s.dtx = false;
  await oda.localParticipant.publishTrack(iz, s);
  if (oynaticilar.get(o.sid) !== o) { oda.bilerek = true; await oda.disconnect().catch(() => {}); return; }
  o.oda = oda; o.kaynak = kaynak; o.uyan?.();
}
async function yenidenBaglan(o, yeniOturum) {
  if (o.baglaniyor) return; o.baglaniyor = true;
  try {
    for (let i = 0; i < 4 && oynaticilar.get(o.sid) === o; i++) {
      try { if (!yeniOturum && i === 0 && o.baglanti) gonder(4, { guild_id: o.sid, channel_id: null, connection_id: o.baglanti }); o.ayriliyor = true; await bekle(1000 * (i + 1)); o.ayriliyor = false; return await odaBaglan(o, await sesIzni(o.sid, o.k)); }
      catch (e) { console.error('Sese yeniden bağlanılamadı:', e.message); }
    }
    if (oynaticilar.get(o.sid) === o) { yolla(o.yazi, '📡 Evrenle bağlantım koptu, odadan ayrıldım. `!çal` yazarsanız geri gelirim.').catch(() => {}); await ayril(o); }
  } finally { o.baglaniyor = o.ayriliyor = false; }
}
async function ayril(o) {
  if (oynaticilar.get(o.sid) === o) oynaticilar.delete(o.sid); clearTimeout(o.bosZ); clearTimeout(o.yalnizZ); clearTimeout(o.uykuZ); o.sira = []; kes(o); await odaKapat(o);
  if (o.baglanti) gonder(4, { guild_id: o.sid, channel_id: null, connection_id: o.baglanti });
}
const gelenler = new Map(); // aynı anda iki kişi çağırırsa tek oynatıcı kurulsun
async function oynaticiAl(x) {
  const k = sesAl(x.sid).get(x.uid)?.k; if (!k) dur('Önce bir ses odasına girin, sonra beni çağırın. 🎧'); if (!rtc) dur('Ses paketim yüklenmemiş. Sunucu sahibi **Logs** kısmına bakmalı.');
  if (gelenler.has(x.sid)) await gelenler.get(x.sid).catch(() => {}); const v = oynaticilar.get(x.sid);
  if (v) { if (v.k === k) { v.yazi = x.cid; return v; } if (dinleyen(x.sid, v.k).length && !x.dj) dur(`Şu an <#${v.k}> odasında çalıyorum, oraya gelin.`); v.yazi = x.cid; v.tasiniyor = true; try { await odaBaglan(v, await sesIzni(x.sid, k, v.baglanti)); } finally { v.tasiniyor = false; } return v; }
  const is = (async () => {
    const o = { sid: x.sid, k, yazi: x.cid, sira: [], gecmis: [], simdi: null, ses: 80, tekrar: 'kapat', efekt: null, evren: null, oy: new Set(), duraklat: false, kes: false, yeniden: null, konum: 0, hata: 0 };
    oynaticilar.set(x.sid, o); try { await odaBaglan(o, await sesIzni(x.sid, k)); return o; } catch (e) { await ayril(o); throw e; }
  })(); gelenler.set(x.sid, is); try { return await is; } finally { gelenler.delete(x.sid); }
}

/* ───────────── Çalma motoru ───────────── */
function kes(o) { o.kes = true; o.duraklat = false; o.uyan?.(); o.surec?.kill('SIGKILL'); try { o.kaynak?.clearQueue(); } catch {} }
function bastan(o, sn) { o.yeniden = Math.max(0, sn); o.uyan?.(); o.surec?.kill('SIGKILL'); try { o.kaynak?.clearQueue(); } catch {} }
const uyku = (o, ms) => new Promise(r => { const z = setTimeout(r, ms); o.uyan = () => { clearTimeout(z); r(); }; });
function seviyeAyarla(b, ses) { const c = new Int16Array(b.length / 2), g = ses / 100; for (let i = 0; i < c.length; i++) { const v = b.readInt16LE(i * 2) * g; c[i] = v > 32767 ? 32767 : v < -32768 ? -32768 : v; } return c; }
// Sesi Node indirir, ffmpeg yalnızca çözer. Bağlantı koparsa kaldığı bayttan sürer.
class KaynakHata extends Error {}
async function* indir(p, sinyal) {
  let yer = 0, tekrar = 0; const adresler = [parcaAdresi(p), ...(p.yedek || [])]; let ai = 0;
  for (;;) {
    let r; try { r = await fetch(adresler[ai], { headers: { 'User-Agent': UA, ...(yer && { Range: `bytes=${yer}-` }), ...(p.tur === 'audius' && AUDIUS_ANAHTAR && { 'x-api-key': AUDIUS_ANAHTAR }) }, signal: sinyal }); } catch (e) { if (sinyal.aborted) return; if (ai < adresler.length - 1) { ai++; continue; } if (++tekrar > 3) throw new KaynakHata(`bağlantı: ${e.cause?.code || e.message}`); await bekle(1000 * tekrar); continue; }
    if (r.status === 416 && yer) return; if (!r.ok || !r.body) { await r.body?.cancel().catch(() => {}); if (ai < adresler.length - 1) { ai++; continue; } if (r.status >= 500 && ++tekrar <= 3) { await bekle(1000 * tekrar); continue; } throw new KaynakHata(`${p.tur} ${r.status}`); }
    if (/text\/html|application\/json/.test(r.headers.get('content-type') || '')) { await r.body.cancel().catch(() => {}); throw new KaynakHata(`${p.tur} ses yerine sayfa verdi`); }
    let atla = yer && r.status !== 206 ? yer : 0; // sunucu Range desteklemiyorsa baştan gelen kısmı atla
    try { for await (const v of r.body) { if (atla) { if (v.length <= atla) { atla -= v.length; continue; } const k = v.subarray(atla); atla = 0; yer += k.length; yield k; } else { yer += v.length; yield v; } } if (p.tur !== 'radyo') return; if (++tekrar > 5) return; await bekle(1000); yer = 0; }
    catch (e) { if (sinyal.aborted) return; if (++tekrar > 5) throw new KaynakHata('bağlantı koptu'); await bekle(1000); if (p.tur === 'radyo') yer = 0; }
  }
}
async function akit(o, p, bas) {
  const ef = EFEKT[o.efekt], hiz = ef?.hiz || 1, iptal = new AbortController(); let hata = '', kHata = null, n = 0, kalan = Buffer.alloc(0), gecici = null; o.sebep = null;
  if (!ffmpegVar) { o.sebep = 'ses çözücü kurulmamış'; return 'hata'; }
  if (p.tur === 'dosya') { // mp4 gibi dosyalar baştan sona okunmadan çözülemez
    gecici = path.join(os.tmpdir(), `juke-${process.pid}-${Date.now()}`);
    try { let b = 0; await pipeline(Readable.from((async function* () { for await (const v of indir(p, iptal.signal)) { if ((b += v.length) > 60e6) throw new KaynakHata('dosya 60 MB sınırını aşıyor'); yield v; } })()), fs.createWriteStream(gecici)); } catch (e) { fs.rmSync(gecici, { force: true }); o.sebep = e instanceof KaynakHata ? e.message : 'dosya indirilemedi'; return 'hata'; }
  }
  const arg = ['-hide_banner', '-loglevel', 'error', '-nostdin', '-protocol_whitelist', 'file,pipe', ...(bas && p.sure ? ['-ss', String(bas)] : []), '-i', gecici || 'pipe:0', '-vn', '-sn', '-dn', ...(ef ? ['-af', ef.f] : []), '-threads', '1', '-f', 's16le', '-ar', String(HIZ), '-ac', String(KANAL), 'pipe:1'];
  const s = o.surec = spawn(FFMPEG, arg, { stdio: [gecici ? 'ignore' : 'pipe', 'pipe', 'pipe'] }); s.stderr.on('data', d => { if (hata.length < 600) hata += d; }); s.on('error', e => { hata = e.message; s.stdout.destroy(); });
  if (!gecici) pipeline(Readable.from(indir(p, iptal.signal)), s.stdin).catch(e => { if (e instanceof KaynakHata) { kHata = e.message; s.stdin.destroy(); } });
  const birak = () => o.kes || o.yeniden !== null; o.konum = bas;
  try {
    disari: for await (const v of s.stdout) {
      kalan = kalan.length ? Buffer.concat([kalan, v]) : v; let i = 0;
      for (; i + KARE <= kalan.length; i += KARE) {
        while ((o.duraklat || !o.kaynak) && !birak()) await uyku(o, 1000); if (birak()) break disari;
        const c = seviyeAyarla(kalan.subarray(i, i + KARE), o.ses);
        try { await o.kaynak.captureFrame(new rtc.AudioFrame(c, HIZ, KANAL, ORNEK)); } catch (e) { if (o.kaynak && !o.baglaniyor && !o.tasiniyor && !birak()) { console.error('Ses karesi:', e.message); await bekle(200); } }
        n++; o.konum = bas + n * 0.02 * hiz;
      }
      kalan = kalan.subarray(i);
    }
  } catch (e) { if (!birak()) hata ||= e.message; }
  iptal.abort(); s.kill('SIGKILL'); if (gecici) fs.rmSync(gecici, { force: true }); if (o.surec === s) o.surec = null; if (birak()) return 'kesildi';
  if (n < 25) { o.sebep = kHata || (s.signalCode && s.signalCode !== 'SIGKILL' ? `ses çözücü çöktü (${s.signalCode})` : /Invalid data/.test(hata) ? 'ses biçimi tanınmadı' : 'ses gelmedi'); console.error(`Çalınamadı (${p.tur} ${p.ad}): ${o.sebep}.`, hata.trim().slice(0, 300)); return 'hata'; }
  await Promise.race([o.kaynak?.waitForPlayout?.().catch(() => {}), bekle(1000)]); return 'bitti';
}
const TEPKI = ['⏯️', '⏭️', '🔀', '🔁', '⏹️'];
async function duyur(o, p) {
  const m = await kutu(o.yazi, `🎵 ${p.ad}`, `${p.kim ? `**${p.kim}**\n` : ''}${p.sure ? `⏱️ ${dk(p.sure)}` : '🔴 Canlı'} • ${KAYNAK[p.tur]}\n${p.evren ? `${EVREN[o.evren]?.ad || 'Evren'} seçti` : `İsteyen: ${kisi(p.isteyen)}`}${o.sira.length ? `\nSırada ${o.sira.length} parça var` : ''}`);
  if (o.simdi !== p) return; o.mesaj = m.id; for (const t of TEPKI) { if (o.mesaj !== m.id) return; await api('PUT', `/channels/${o.yazi}/messages/${m.id}/reactions/${encodeURIComponent(t)}/@me`); }
}
async function dongu(o) {
  if (o.calisiyor) return; o.calisiyor = true; clearTimeout(o.bosZ);
  try {
    while (oynaticilar.get(o.sid) === o) {
      if (!o.sira.length && o.evren) await evrenDoldur(o).catch(e => console.error('Evren:', e.message));
      const p = o.sira.shift();
      if (!p) { if (o.simdi) yolla(o.yazi, '🌌 Sıra bitti. Yeni şarkı için `!çal`, durmadan müzik için `!evren` yazın.').catch(() => {}); o.simdi = null; o.mesaj = null; o.bosZ = setTimeout(() => ayril(o).catch(() => {}), BEKLE_BOS); return; }
      const ayni = o.simdi === p; if (o.simdi && !ayni && !o.geri) o.eskiler = [...(o.eskiler || []), o.simdi].slice(-20); o.geri = false; o.simdi = p; o.kes = false; o.yeniden = null; o.oy.clear(); if (p.id) o.gecmis = [...o.gecmis, p.id].slice(-60);
      if (!ayni) duyur(o, p).catch(e => console.error('Duyuru:', e.message)); if (p.tur === 'radyo' && !process.env.JUKEBOX_RADYO) fetch(`${RADYO}/url/${p.id}`, { headers: { 'User-Agent': UA } }).then(r => r.text()).catch(() => {});
      let bas = 0, sonuc; for (;;) { sonuc = await akit(o, p, bas); if (o.yeniden === null || o.kes) break; bas = o.yeniden; o.yeniden = null; }
      if (sonuc === 'hata') { yolla(o.yazi, `😕 **${p.ad}** çalınamadı, geçiyorum.\nSebep: ${o.sebep || 'bilinmiyor'}`).catch(() => {}); if (++o.hata >= 4) { o.sira = []; o.evren = null; o.hata = 0; yolla(o.yazi, 'Arka arkaya çalamadım, durdum. Birazdan tekrar deneyin.').catch(() => {}); } await bekle(500); continue; }
      o.hata = 0; if (o.tekrar === 'sarki' && sonuc === 'bitti') o.sira.unshift(p); else if (o.tekrar === 'sira' && !p.evren && !o.silindi) o.sira.push(p); o.silindi = false;
    }
  } finally { o.calisiyor = false; }
}

/* ───────────── Komutlar ───────────── */
const komutlar = new Map(), liste = [];
const komut = (adlar, kul, ac, fn) => { liste.push([kul, ac]); for (const a of adlar.split('|')) komutlar.set(a, fn); };
function aktif(x) { const o = oynaticilar.get(x.sid); if (!o) dur('Şu an hiçbir şey çalmıyorum. Başlamak için: `!çal şarkı adı`'); if (sesAl(x.sid).get(x.uid)?.k !== o.k && !x.dj) dur(`Beni yönetmek için <#${o.k}> odasında olmalısınız.`); return o; }
// Odada tek başınaysa, DJ ise ya da parçayı kendi istediyse serbest
const serbest = (x, o) => x.dj || dinleyen(x.sid, o.k).length <= 1 || o.simdi?.isteyen === x.uid;
const djGerek = (x, o) => { if (!x.dj && dinleyen(x.sid, o.k).length > 1) dur('Odada başkaları da var, bunu **DJ** rolü olanlar yapabilir.'); };
function oyla(x, o) { const l = dinleyen(x.sid, o.k); if (l.includes(x.uid)) o.oy.add(x.uid); const n = [...o.oy].filter(i => l.includes(i)).length, g = Math.ceil(l.length / 2); return n >= g ? null : `🗳️ Atlamak için ${n}/${g} oy. Katılan \`!atla\` yazsın.`; }
const SINIR = 100;
async function ekle(x, l) {
  l = l.map(p => ({ ...p, isteyen: x.uid })); const o = await oynaticiAl(x); const yer = SINIR - o.sira.length; if (yer <= 0) dur(`Sıra dolu, en fazla ${SINIR} parça alıyorum.`); l = l.slice(0, yer);
  const i = o.sira.findIndex(p => p.evren), n = i < 0 ? o.sira.length : i; o.sira.splice(n, 0, ...l); const caliyor = !!o.simdi; dongu(o).catch(e => console.error('Çalma:', e));
  if (caliyor) return x.yanit(l.length > 1 ? `➕ ${l.length} parça sıraya eklendi.` : `➕ **${l[0].ad}** sıraya eklendi (${n + 1}. sırada).`); if (l.length > 1) return x.yanit(`➕ ${l.length} parça eklendi.`);
}
const secimler = new Map();
function secimSun(x, l, baslik, on = '') { secimler.set(x.cid + x.uid, { l, son: Date.now() + 45000 }); return kutu(x.cid, baslik, `${on}${l.map((p, i) => `**${i + 1}.** ${p.ad}${p.kim ? ` • ${p.kim}` : ''}${p.sure ? ` (${dk(p.sure)})` : ''}`).join('\n')}\n\nSeçmek için numarasını yazın.`); }
komut('cal|play|oynat|p', 'çal şarkı adı', 'Şarkıyı bulup çalar (ses dosyası da ekleyebilirsiniz)', async x => {
  const ek = (x.m.attachments || []).filter(a => a.url && /^(audio|video)\//.test(a.content_type || '')); if (ek.length) return ekle(x, ek.map(a => ({ tur: 'dosya', url: a.url, ad: kisalt(a.filename?.replace(/\.\w+$/, ''), 90) || 'Dosya', kim: '', sure: a.duration || 0 })));
  const q = x.args.join(' ').trim(); if (!q) { const o = oynaticilar.get(x.sid); if (o?.duraklat) { aktif(x); o.duraklat = false; o.uyan?.(); return x.yanit('▶️ Devam ediyor.'); } dur('Ne çalayım? Örnek: `!çal lofi`'); }
  if (/^https?:\/\/(www\.)?audius\.co\//i.test(q)) { const l = await kaynakDene(() => audiusLink(q)); if (!l.length) dur('Bu linkte çalabileceğim bir şey yok.'); return ekle(x, l); }
  if (!sesAl(x.sid).get(x.uid)?.k) dur('Önce bir ses odasına girin, sonra beni çağırın. 🎧');
  let ad = q; const link = /^https?:\/\//i.test(q);
  if (link) { if (!LINK.some(a => a[0].test(q))) dur('YouTube şarkı linki, Spotify şarkı linki ya da Audius linki atabilirsiniz. Liste ve albüm linkleri çalışmıyor.'); ad = await linkAdi(q).catch(() => null); if (!ad) dur('Bu linkteki şarkının adını okuyamadım. Adını yazarak dener misiniz?'); }
  const l = await kaynakDene(() => bul(ad)); const iyi = l[0];
  if (iyi?.[1] > 0.74) return ekle(x, [iyi[0]]);
  // Yanlış şarkıyı çalmak yerine dürüstçe söyle, yakınları seçtir
  const dinle = `[YouTube'da aç](${link ? q : `https://www.youtube.com/results?search_query=${encodeURIComponent(ad)}`})`;
  if (!l.length) dur(`**${kisalt(ad, 80)}** çalabildiğim arşivde yok. ${dinle}\nSes dosyası sizdeyse mesaja ekleyip \`!çal\` yazın.`);
  return secimSun(x, l.slice(0, 5).map(a => a[0]), `🔎 ${kisalt(ad, 60)}`, `Tam bunu arşivimde bulamadım. ${dinle}\nBunlar yakın sonuçlar:\n\n`);
});
async function kaynakDene(f) { try { return await f(); } catch (e) { if (e instanceof Uyari) throw e; console.error('Kaynak:', e.message); dur('Müzik arşivine ulaşamadım, birazdan tekrar deneyin.'); } }
komut('ara|search', 'ara şarkı adı', '5 sonuç gösterir, siz seçersiniz', async x => { const q = x.args.join(' '); if (!q) dur('Ne arayayım? Örnek: `!ara piano`'); const l = (await kaynakDene(() => bul(q))).slice(0, 5).map(a => a[0]); if (!l.length) dur('Sonuç bulamadım.'); return secimSun(x, l, `🔎 ${kisalt(q, 60)}`); });
komut('radyo|radio', 'radyo adı', 'Canlı radyo açar', async x => { const q = x.args.join(' '); if (!q) dur('Hangi radyo? Örnek: `!radyo jazz`'); const l = await kaynakDene(() => radyoAra(q)); if (!l.length) dur('Böyle bir radyo bulamadım.'); return l.length === 1 ? ekle(x, l) : secimSun(x, l, `📻 ${kisalt(q, 60)}`); });
komut('evren|evrenler|universe', 'evren [ad]', 'O türden durmadan müzik çalar', async x => {
  const a = sade(x.args[0] || ''); if (!a) return kutu(x.cid, '🌌 Evrenler', `${Object.entries(EVREN).map(([k, e]) => `${e.ad}: ${e.ac} (\`!evren ${k}\`)`).join('\n')}\n\nKapatmak için \`!evren kapat\``);
  if (a === 'kapat') { const o = aktif(x); djGerek(x, o); o.evren = null; o.sira = o.sira.filter(p => !p.evren); return x.yanit('🌌 Evren kapandı, sıradaki istekler bitince dururum.'); }
  if (a !== 'rastgele' && !Object.hasOwn(EVREN, a)) dur('Böyle bir evren yok. Liste için: `!evren`'); const o = await oynaticiAl(x); if (o.simdi) djGerek(x, o); o.evren = a === 'rastgele' ? sec(Object.keys(EVREN)) : a; o.sira = o.sira.filter(p => !p.evren);
  await x.yanit(`${EVREN[o.evren].ad} açıldı. Geçit kuruluyor...`); if (o.simdi?.evren) kes(o); dongu(o).catch(e => console.error('Çalma:', e));
});
komut('duraklat|pause', 'duraklat', 'Müziği duraklatır', async x => { const o = aktif(x); djGerek(x, o); if (!o.simdi || o.duraklat) dur('Zaten çalmıyor.'); duraklat(o); return x.yanit('⏸️ Zaman durdu. Devam için `!devam`.'); });
const duraklat = o => { o.duraklat = true; try { o.kaynak?.clearQueue(); } catch {} };
komut('devam|resume', 'devam', 'Kaldığı yerden sürdürür', async x => { const o = aktif(x); if (!o.duraklat) dur('Zaten çalıyorum.'); o.duraklat = false; o.uyan?.(); return x.yanit('▶️ Devam ediyor.'); });
komut('atla|gec|skip|sonraki', 'atla', 'Sonraki parçaya geçer (kalabalıkta oylama)', async x => { const o = aktif(x); if (!o.simdi) dur('Atlanacak bir şey yok.'); if (!serbest(x, o)) { const t = oyla(x, o); if (t) return x.yanit(t); } kes(o); return x.yanit('⏭️ Geçtim.'); });
komut('dur|stop|ayril|cik', 'dur', 'Sırayı siler, odadan çıkar', async x => { const o = aktif(x); djGerek(x, o); await ayril(o); return x.yanit('👋 Başka evrenlere gidiyorum. Çağırmanız yeter.'); });
komut('gel', 'gel', 'Bulunduğunuz ses odasına gelir', async x => { const o = await oynaticiAl(x); if (!o.simdi) { clearTimeout(o.bosZ); o.bosZ = setTimeout(() => ayril(o).catch(() => {}), BEKLE_BOS); } return x.yanit(`🎧 <#${o.k}> odasındayım. Ne çalalım?`); });
komut('simdi|np|calan', 'şimdi', 'Çalan parçayı gösterir', async x => { const o = oynaticilar.get(x.sid), p = o?.simdi; if (!p) dur('Şu an bir şey çalmıyor.'); const n = p.sure ? Math.min(19, Math.floor(o.konum / p.sure * 20)) : 0; return kutu(x.cid, `🎵 ${p.ad}`, `${p.kim ? `**${p.kim}**\n` : ''}${p.sure ? `${'▬'.repeat(n)}🔘${'▬'.repeat(19 - n)}\n${dk(o.konum)} / ${dk(p.sure)}` : `🔴 Canlı • ${dk(o.konum)} dinlendi`}\n🔉 ${o.ses} • 🔁 ${TEKRAR[o.tekrar]}${o.efekt ? ` • ${EFEKT[o.efekt].ad}` : ''}${o.evren ? ` • ${EVREN[o.evren].ad}` : ''}${o.duraklat ? '\n⏸️ Duraklatıldı' : ''}`); });
komut('sira|queue|liste|q', 'sıra [sayfa]', 'Bekleyen parçaları gösterir', async x => { const o = oynaticilar.get(x.sid); if (!o?.simdi) dur('Sıra boş. `!çal` ile başlayın.'); const s = Math.max(1, Math.ceil(o.sira.length / 10)), n = Math.min(s, Math.max(1, parseInt(x.args[0]) || 1)), t = o.sira.reduce((a, p) => a + p.sure, 0); return kutu(x.cid, `📜 Sıra (${o.sira.length} parça${t ? `, ${dk(t)}` : ''})`, `▶️ **${o.simdi.ad}**\n${o.sira.slice((n - 1) * 10, n * 10).map((p, i) => `${(n - 1) * 10 + i + 1}. ${p.ad}${p.sure ? ` (${dk(p.sure)})` : ''}${p.evren ? ' 🌌' : ''}`).join('\n') || 'Sırada başka parça yok.'}${s > 1 ? `\n\nSayfa ${n}/${s}` : ''}`); });
komut('karistir|shuffle', 'karıştır', 'Sırayı karıştırır', async x => { const o = aktif(x); djGerek(x, o); if (o.sira.length < 2) dur('Karıştıracak kadar parça yok.'); karistir(o.sira); return x.yanit('🔀 Evrenler birbirine karıştı.'); });
const TEKRAR = { kapat: 'tekrar kapalı', sarki: 'şarkı tekrarı', sira: 'sıra tekrarı' };
komut('tekrar|loop|tekrarla', 'tekrar şarkı/sıra/kapat', 'Şarkıyı ya da sırayı tekrarlar', async x => { const o = aktif(x); djGerek(x, o); const a = sade(x.args[0] || ''); if (a && !Object.hasOwn(TEKRAR, a)) dur('Seçenekler: şarkı, sıra, kapat'); o.tekrar = a || { kapat: 'sarki', sarki: 'sira', sira: 'kapat' }[o.tekrar]; return x.yanit(`🔁 Yeni ayar: **${TEKRAR[o.tekrar]}**`); });
komut('ses|volume', 'ses 80', 'Sesi ayarlar (0-150)', async x => { const o = aktif(x); if (!x.args.length) return x.yanit(`🔉 Ses: ${o.ses}`); djGerek(x, o); const n = parseInt(x.args[0]); if (!(n >= 0 && n <= 150)) dur('0 ile 150 arasında bir sayı verin.'); o.ses = n; return x.yanit(`🔉 Ses ${n} oldu.${n > 100 ? ' Kulaklara dikkat!' : ''}`); });
komut('sar|seek', 'sar 1:30', 'Şarkının o anına gider', async x => { const o = aktif(x); djGerek(x, o); if (!o.simdi?.sure) dur('Bu parçada sarma yapılamıyor.'); const e = /^(?:(\d+):)?(?:(\d{1,2}):)?(\d{1,4})$/.exec(x.args[0] || ''); if (!e) dur('Örnek: `!sar 1:30`'); const sn = (x.args[0].split(':').map(Number)).reduce((a, b) => a * 60 + b, 0); if (sn >= o.simdi.sure) dur(`Parça ${dk(o.simdi.sure)} uzunluğunda.`); bastan(o, sn); return x.yanit(`⏩ ${dk(sn)} anına geçtim.`); });
komut('efekt|filtre', 'efekt bas/nightcore/yavaş/uzay/dönen/kapat', 'Ses efekti uygular', async x => { const o = aktif(x), a = sade(x.args[0] || ''); if (!a || (a !== 'kapat' && !Object.hasOwn(EFEKT, a))) dur(`Efektler: ${Object.entries(EFEKT).map(([k, e]) => `${e.ad} (\`!efekt ${k}\`)`).join(', ')}, kapatmak için \`!efekt kapat\``); djGerek(x, o); o.efekt = a === 'kapat' ? null : a; if (o.simdi) bastan(o, o.simdi.sure ? o.konum : 0); return x.yanit(o.efekt ? `${EFEKT[a].ad} efekti açık.` : 'Efektler kapandı.'); });
komut('cikar|remove', 'çıkar 3', 'Sıradan parça siler', async x => { const o = aktif(x), n = parseInt(x.args[0]), p = o.sira[n - 1]; if (!p) dur('Sırada o numara yok. Liste için: `!sıra`'); if (p.isteyen !== x.uid) djGerek(x, o); o.sira.splice(n - 1, 1); return x.yanit(`🗑️ **${p.ad}** sıradan çıktı.`); });
komut('siratemizle|clear', 'sıratemizle', 'Bekleyen sırayı boşaltır', async x => { const o = aktif(x); djGerek(x, o); o.sira = []; return x.yanit('🧹 Sıra boşaldı, çalan parça sürüyor.'); });
komut('trend|populer|top10', 'trend', 'Haftanın en çok dinlenen 5 parçası', async x => { const l = (await kaynakDene(() => audius('/tracks/trending', { time: 'week' })) || []).map(audiusParca).filter(Boolean).slice(0, 5); if (!l.length) dur('Listeyi alamadım.'); return secimSun(x, l, '🔥 Haftanın parçaları'); });
komut('geri|onceki|previous', 'geri', 'Önceki parçaya döner', async x => { const o = aktif(x); djGerek(x, o); const p = o.eskiler?.pop(); if (!p) dur('Geride parça yok.'); if (o.simdi) o.sira.unshift(p, o.simdi); else o.sira.unshift(p); o.geri = true; o.silindi = true; if (o.simdi) kes(o); dongu(o).catch(e => console.error('Çalma:', e)); return x.yanit(`⏮️ **${p.ad}** parçasına döndüm.`); });
komut('bastan|replay', 'baştan', 'Çalan parçayı başa sarar', async x => { const o = aktif(x); djGerek(x, o); if (!o.simdi?.sure) dur('Bunu başa saramam.'); bastan(o, 0); return x.yanit('⏮️ Baştan alıyorum.'); });
komut('benzer|similar', 'benzer', 'Çalan parçanın sanatçısından parçalar ekler', async x => { const o = aktif(x), p = o.simdi; if (p?.tur !== 'audius') dur('Bunun için Audius\'tan bir parça çalıyor olmalı.'); const l = (await kaynakDene(() => audiusAra(p.kim, 30))).filter(a => a.kim === p.kim && a.id !== p.id && !o.sira.some(b => b.id === a.id)).slice(0, 5); if (!l.length) dur('Benzer parça bulamadım.'); return ekle(x, l); });
komut('kaydet|grab', 'kaydet', 'Çalan parçayı size özel mesajla atar', async x => { const p = oynaticilar.get(x.sid)?.simdi; if (!p) dur('Şu an bir şey çalmıyor.'); try { const d = await api('POST', '/users/@me/channels', { recipient_id: x.uid }); await yolla(d.id, `💾 **${p.ad}**${p.kim ? ` • ${p.kim}` : ''}\nTekrar dinlemek için: \`!${p.tur === 'radyo' ? 'radyo' : 'çal'} ${kisalt(`${p.ad} ${p.tur === 'radyo' ? '' : p.kim}`, 120)}\``); } catch { dur('Size özel mesaj atamadım, mesajlarınız kapalı olabilir.'); } return x.yanit('💾 Özel mesajlarınıza attım.'); });
komut('uyku|sleep', 'uyku 30', 'Seçtiğiniz dakika sonra kapanır (0 iptal)', async x => { const o = aktif(x); djGerek(x, o); const n = parseInt(x.args[0]); if (!(n >= 0 && n <= 600)) dur('Örnek: `!uyku 30` (dakika)'); clearTimeout(o.uykuZ); if (n) o.uykuZ = setTimeout(() => { yolla(o.yazi, '🌙 Uyku vakti, müziği kapattım. İyi geceler.').catch(() => {}); ayril(o).catch(() => {}); }, n * 60000); return x.yanit(n ? `🌙 ${n} dakika sonra kapanacağım.` : 'Uyku zamanlayıcısı iptal.'); });
komut('muzik|jukebox', 'müzik', 'Bu listeyi gösterir', async x => kutu(x.cid, '🌌 Multiverse Jukebox', `${liste.map(([k, a]) => `\`!${k}\`: ${a}`).join('\n')}\n\nÇalan şarkının altındaki emojilere dokunarak da yönetebilirsiniz.\n**DJ** adlı rolü olanlar her şeyi oylamasız yapar. Müzik: Audius ve Radio Browser.`));

async function calistir(x, fn) {
  try { await fn(x); } catch (e) {
    if (e instanceof Uyari) return x.yanit(e.message).catch(() => {}); console.error('Komut hatası:', e?.message || e);
    return x.yanit(e?.durum === 403 ? 'Buna iznim yok. Odada **Bağlan** ve **Konuş**, sohbette **Mesaj gönder** ve **Tepki ekle** izinlerim olmalı.' : 'Evrenler arası bir aksilik oldu, tekrar dener misiniz?').catch(() => {});
  }
}
async function mesaj(m) {
  if (!m.guild_id || !m.author || m.author.bot || m.webhook_id) return; const t = (m.content || '').trim(), uid = m.author.id, a = m.channel_id + uid;
  const e = /^[!+]\s*(?=\p{L})/u.exec(t) || new RegExp(`^<@!?${BEN.id}>\\s*`).exec(t), se = secimler.get(a), secildi = se && /^[1-5]$/.test(t) && se.l[t - 1]; if (!e && !secildi) return;
  const s = await sunucuAl(m.guild_id), x = { m, s, sid: m.guild_id, cid: m.channel_id, uid, dj: djMi(s, uid, m.member?.roles), args: [], yanit: t => yolla(m.channel_id, t, m.id) };
  if (secildi) { secimler.delete(a); if (se.son > Date.now()) return calistir(x, () => ekle(x, [secildi])); return; }
  const p = t.slice(e[0].length).split(/\s+/), fn = komutlar.get(sade(p[0] || 'muzik')); if (!fn) return; x.args = p.slice(1); return calistir(x, fn);
}
async function tepki(e) {
  const o = oynaticilar.get(e.guild_id), uid = e.user_id; if (!o || o.mesaj !== e.message_id || uid === BEN.id || e.member?.user?.bot || sesAl(o.sid).get(uid)?.k !== o.k) return;
  const s = await sunucuAl(o.sid), roller = e.member?.roles || (await api('GET', `/guilds/${o.sid}/members/${uid}`)).roles; const x = { m: { id: null }, s, sid: o.sid, cid: o.yazi, uid, dj: djMi(s, uid, roller), args: [], yanit: t => yolla(o.yazi, `${kisi(uid)} ${t}`) };
  const ad = { '⏯': o.duraklat ? 'devam' : 'duraklat', '⏭': 'atla', '🔀': 'karistir', '🔁': 'tekrar', '⏹': 'dur' }[String(e.emoji?.name).replace(/\uFE0F/g, '')]; if (ad) return calistir(x, komutlar.get(ad));
}
function sesOlay(v) {
  if (!v.guild_id) return; const m = sesAl(v.guild_id), o = oynaticilar.get(v.guild_id);
  if (v.user_id === BEN.id) { if (o && !v.channel_id && v.connection_id === o.baglanti && !o.ayriliyor && !o.tasiniyor) { o.baglanti = null; return ayril(o); } if (o && v.channel_id && v.connection_id === o.baglanti) o.k = v.channel_id; }
  else if (v.channel_id) m.set(v.user_id, { k: v.channel_id, bot: v.member?.user?.bot }); else m.delete(v.user_id);
  if (!o) return; if (dinleyen(o.sid, o.k).length) { clearTimeout(o.yalnizZ); o.yalnizZ = null; } else o.yalnizZ ??= setTimeout(() => { yolla(o.yazi, '🌌 Odada kimse kalmadı, ben de kaçtım.').catch(() => {}); ayril(o).catch(() => {}); }, BEKLE_BOS);
}
async function olay(t, d) {
  switch (t) {
    case 'GUILD_CREATE': { if (d.unavailable || !d.roles) return; sunucular.set(d.id, { id: d.id, sahip: (d.properties || d).owner_id, roller: new Map(d.roles.map(r => [r.id, r])) }); const m = new Map(); for (const v of d.voice_states || []) if (v.channel_id && v.user_id !== BEN.id) m.set(v.user_id, { k: v.channel_id, bot: v.member?.user?.bot }); sesler.set(d.id, m); return; }
    case 'GUILD_DELETE': { const o = oynaticilar.get(d.id); if (o) await ayril(o); sunucular.delete(d.id); return; }
    case 'GUILD_UPDATE': case 'GUILD_ROLE_UPDATE_BULK': sunucular.delete(d.guild_id || d.id); return;
    case 'GUILD_ROLE_CREATE': case 'GUILD_ROLE_UPDATE': sunucular.get(d.guild_id)?.roller.set(d.role.id, d.role); return;
    case 'GUILD_ROLE_DELETE': sunucular.get(d.guild_id)?.roller.delete(d.role_id); return;
    case 'VOICE_STATE_UPDATE': return sesOlay(d);
    case 'VOICE_SERVER_UPDATE': { const b = izinBekleyen.get(d.guild_id); if (b) return b.cozum(d); const o = oynaticilar.get(d.guild_id); if (o && d.connection_id === o.baglanti) { o.tasiniyor = true; try { await odaBaglan(o, d); } finally { o.tasiniyor = false; } } return; } // yetkili bizi başka odaya taşıdı
    case 'MESSAGE_REACTION_ADD': case 'MESSAGE_REACTION_REMOVE': return tepki(d);
    case 'MESSAGE_CREATE': return mesaj(d);
  }
}

/* ───────────── Gateway bağlantısı ───────────── */
let oturum = null, sira = null, deneme = 0, durum = 'başlıyor', kapaniyor = false, gonder = () => {};
async function baglan() {
  let u; try { u = new URL((await (await fetch(`${KOK}/.well-known/tebhos`, { signal: AbortSignal.timeout(20000) })).json()).endpoints.gateway); } catch (e) { console.error('TEBHOS adresi alınamadı:', e.message); return tekrar(); }
  u.searchParams.set('v', '1'); u.searchParams.set('encoding', 'json'); const ws = new WebSocket(u); let kalp, cevap = true, hazir, bitti = false;
  const at = (op, d) => ws.readyState === 1 && ws.send(JSON.stringify({ op, d })); gonder = at;
  const tanit = () => { clearTimeout(hazir); hazir = setTimeout(tanit, 30000); at(2, { token: TOKEN, properties: { os: 'Linux', browser: 'Jukebox', device: 'Jukebox' } }); };
  const kapat = kod => { if (bitti) return; bitti = true; clearInterval(kalp); clearTimeout(hazir); clearTimeout(acilis); try { ws.close(); } catch {} if (kapaniyor) return;
    if (kod === 4004 && !oturum) { durum = 'TOKEN HATALI'; return console.error('❌ Token hatalı. Jukebox botunun token\'ını yenileyip JUKEBOX_BOT_TOKEN değerini güncelle.'); } if (kod === 4004 || kod === 4007) oturum = sira = null; durum = 'yeniden bağlanıyor'; console.log('Bağlantı koptu:', kod); tekrar(kod === 4008 ? 15000 : 0); };
  const acilis = setTimeout(() => kapat('zaman aşımı'), 30000); ws.onclose = e => kapat(e.code); ws.onerror = () => kapat('ağ hatası');
  ws.onmessage = e => {
    const p = JSON.parse(e.data);
    if (p.op === 10) { clearTimeout(acilis); clearInterval(kalp); kalp = setInterval(() => { if (!cevap) return kapat('cevap yok'); cevap = false; at(1, sira); }, p.d.heartbeat_interval); if (oturum) at(6, { token: TOKEN, session_id: oturum, seq: sira }); else tanit(); }
    else if (p.op === 11) cevap = true; else if (p.op === 1) at(1, sira); else if (p.op === 7) kapat('yeniden bağlan');
    else if (p.op === 9) { oturum = sira = null; setTimeout(tanit, 1000 + rnd(3000)); }
    else if (p.op === 12) { console.error('Ses isteği reddedildi:', p.d?.code); if (p.d?.code === 'VOICE_CHANNEL_FULL') for (const b of izinBekleyen.values()) b.red(new Uyari('Ses odası dolu, bana yer açar mısınız?')); }
    else if (p.op === 0) { if (p.s != null) sira = p.s;
      if (p.t === 'READY') { clearTimeout(hazir); oturum = p.d.session_id; BEN = p.d.user; deneme = 0; durum = 'çalışıyor'; console.log(`✅ MULTIVERSE JUKEBOX hazır: ${BEN.username}, ${liste.length} komut${rtc ? '' : `\n❌ Ses paketi yüklenemedi: ${rtcHata}`}${ffmpegVar ? `\n✅ Ses çözücü hazır: ${path.basename(path.dirname(FFMPEG))}` : '\n❌ Ses çözücü (ffmpeg) kurulmamış.'}`); for (const o of oynaticilar.values()) { o.baglanti = null; yenidenBaglan(o, true).catch(() => {}); } }
      else if (p.t === 'RESUMED') { deneme = 0; durum = 'çalışıyor'; } else olay(p.t, p.d).catch(h => console.error(`Olay hatası (${p.t}):`, h?.message || h)); }
  };
}
function tekrar(ek = 0) { const ms = Math.min(30000, 1000 * 2 ** deneme++) + rnd(1000) + ek; setTimeout(baglan, ms); }

/* ───────────── Başlat ───────────── */
if (!TOKEN) { console.error('❌ JUKEBOX_BOT_TOKEN ayarlanmamış.'); process.exit(1); }
if (process.env.PORT) http.createServer((q, r) => { r.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' }); r.end(`Multiverse Jukebox: ${durum}`); }).listen(process.env.PORT);
for (const s of ['SIGTERM', 'SIGINT']) process.on(s, async () => { if (kapaniyor) return; kapaniyor = true; await Promise.race([Promise.all([...oynaticilar.values()].map(ayril)), bekle(4000)]); process.exit(0); });
process.on('uncaughtException', e => console.error('Beklenmeyen hata:', e?.stack || e)); process.on('unhandledRejection', e => console.error('Beklenmeyen hata:', e?.message || e));
setInterval(() => { for (const [k, v] of secimler) if (v.son < Date.now()) secimler.delete(k); }, 60000).unref();
baglan();
