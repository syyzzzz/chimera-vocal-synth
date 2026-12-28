/**
 * The duet page (`?show=<id>`): a pre-rendered song with two (or more) voices, each on its own 3D
 * head, side by side, moving exactly as the engine did when it sang. Nothing is synthesized here:
 * the page plays the mixed track and replays each voice's recorded telemetry at the playhead.
 *
 * A show is a folder `public/shows/<id>/` (gitignored: shows are made locally, often of songs that
 * mustn't be published) holding `show.json`, the mix and one `.tele` per voice from
 * `chimera render notes … --tele`. The voices' renders and the mix must share sample 0.
 *
 *   { "title": "…", "audio": "mix.mp3", "bpm": 103, "downbeat": 0,
 *     "voices": [{ "name": "Lower", "tele": "male.tele" }, { "name": "Upper", "tele": "female.tele" }] }
 *
 * Optional: `bpm` and `downbeat` (s, a bar's first beat) nod the heads on the beat; a voice's
 * `melody` (the melody file it was rendered from) writes its words at its mouth, and the show's
 * `spell` ({"owr": "our"}) writes a syllable spelled for the dictionary as it should read.
 */
import { useEffect, useRef, useState } from "react";
import { AnatomyView3D, type EndingFairyState, type HeadFeed } from "./AnatomyView3D.tsx";
import type { HeadStyle } from "../render/anatomy3d.ts";
import { Screen } from "./Screen.tsx";
import { TeleTrack } from "../../show/tele.ts";
import { Transport } from "../../show/transport.ts";
import { getModel } from "../useModel.ts";
import { VoiceModel } from "../analysis.ts";
import type { ViewFlags } from "../render/anatomy.ts";
import { mouthWords } from "../mouthWords.ts";
import { V } from "../colors.ts";
import { g2p, zh } from "../speech.ts";
import { hasHan, lyricsToSyllables } from "../../wasm/engine.ts";
import { sungWords, wordAt, type Melody, type SungWords } from "../../show/words.ts";
import type { OverlayFn } from "./AnatomyView.tsx";

interface VoiceSpec {
  name: string;
  role?: string;
  tele: string;
  melody?: string;
  color?: string;
  style?: HeadStyle;
}

interface AddonSpec {
  id: string;
  label: string;
  file: string;
  gain?: number;
  defaultOn?: boolean;
  color?: string;
}

interface ShowFile {
  title: string;
  audio: string;
  addons?: AddonSpec[];
  bpm?: number;
  downbeat?: number;
  spell?: Record<string, string>;
  sections?: { label: string; time: number }[];
  endingFairy?: { start: number; pose?: "closeup" | "hip-waist" };
  voices: VoiceSpec[];
  backing?: VoiceSpec[];
}

interface LoadedVoice {
  name: string;
  role?: string;
  track: TeleTrack;
  words: SungWords | null;
  color?: string;
  style?: HeadStyle;
}

interface Loaded {
  show: ShowFile;
  voices: LoadedVoice[];
  backing: LoadedVoice[];
}

/** the heads as the face screen shows them by default, less the measurement labels */
const VIEW: ViewFlags = { pressure: true, particles: true, grid: false, calipers: false };

async function fetchOk(url: string): Promise<Response> {
  const r = await fetch(url);
  if (!r.ok) throw new Error(`${url}: ${r.status} ${r.statusText}`);
  return r;
}

const clock = (t: number) => `${Math.floor(t / 60)}:${String(Math.floor(t % 60)).padStart(2, "0")}`;

export function DuetPage(props: { id: string }) {
  const base = `${import.meta.env.BASE_URL}shows/${props.id}/`;
  // one transport per mount (its context closes on unmount)
  const [transport, setTransport] = useState<Transport | null>(null);
  const [loaded, setLoaded] = useState<Loaded | null>(null);
  const [activeAddons, setActiveAddons] = useState<Record<string, boolean>>({});
  const [error, setError] = useState<string | null>(null);
  const [, setTick] = useState(0);

  useEffect(() => {
    const t = new Transport();
    setTransport(t);
    return () => t.dispose();
  }, []);

  useEffect(() => {
    if (!transport) return;
    let live = true;
    setLoaded(null);
    (async () => {
      const show = (await (await fetchOk(base + "show.json")).json()) as ShowFile;
      if (!show.voices?.length || !show.audio) throw new Error("show.json needs audio and voices");
      const backingSpecs = show.backing ?? [];
      const addonSpecs = show.addons ?? [];
      const allSpecs = [...show.voices, ...backingSpecs];
      const [audio, addonBufs, ...teles] = await Promise.all([
        fetchOk(base + show.audio).then((r) => r.arrayBuffer()),
        Promise.all(addonSpecs.map((a) => fetchOk(base + a.file).then((r) => r.arrayBuffer()))),
        ...allSpecs.map((v) => fetchOk(base + v.tele).then((r) => r.arrayBuffer())),
      ]);
      // the words: syllables as the CLI splits them (the pronouncing dictionary first, as it does)
      const melodies = await Promise.all(allSpecs.map((v) => (v.melody ? fetchOk(base + v.melody).then((r) => r.json() as Promise<Melody>) : null)));
      if (melodies.some(Boolean)) await g2p.load().catch(() => {});
      if (melodies.some((m) => m && !m.syllables && hasHan(m.lyrics))) await zh.load().catch(() => {});
      const words = melodies.map((m) => {
        if (!m) return null;
        try {
          const srcLyrics = m.displayLyrics ?? m.lyrics;
          const syls = m.syllables ?? lyricsToSyllables(srcLyrics);
          return sungWords(m, syls, show.spell);
        } catch (e) {
          console.warn("duet: no words for a voice:", e);
          return null;
        }
      });
      const built: LoadedVoice[] = allSpecs.map((v, i) => ({
        name: v.name,
        role: v.role,
        track: new TeleTrack(teles[i]),
        words: words[i],
        color: v.color,
        style: v.style ? { ...v.style, accent: v.style.accent ?? v.color } : undefined,
      }));
      const voices = built.slice(0, show.voices.length);
      const backing = built.slice(show.voices.length);
      await transport.load(audio);
      const initAddons: Record<string, boolean> = {};
      for (let i = 0; i < addonSpecs.length; i++) {
        const a = addonSpecs[i];
        const on = Boolean(a.defaultOn);
        initAddons[a.id] = on;
        await transport.loadLayer(a.id, addonBufs[i], on ? (a.gain ?? 0.65) : 0);
      }
      if (live) {
        setActiveAddons(initAddons);
        setLoaded({ show, voices, backing });
      }
    })().catch((e: unknown) => live && setError(e instanceof Error ? e.message : String(e)));
    return () => {
      live = false;
    };
  }, [base, transport]);

  useEffect(() => {
    if (!transport || !loaded) return;
    const w = window as unknown as {
      __chimeraExport?: {
        duration: number;
        setTime: (t: number) => void;
        enableAllAddons: () => void;
      };
    };
    w.__chimeraExport = {
      duration: transport.duration,
      setTime: (t: number) => transport.setExportTime(t),
      enableAllAddons: () => {
        const next: Record<string, boolean> = {};
        for (const a of loaded.show.addons ?? []) {
          next[a.id] = true;
          transport.setLayerGain(a.id, a.gain ?? 0.65);
        }
        setActiveAddons(next);
      },
    };
    return () => {
      delete w.__chimeraExport;
    };
  }, [transport, loaded]);

  // the readouts follow the transport: at once on a change, and a few times a second while it plays
  useEffect(() => {
    if (!transport) return;
    const off = transport.subscribe(() => setTick((n) => n + 1));
    const id = setInterval(() => transport.isPlaying && setTick((n) => n + 1), 250);
    return () => {
      off();
      clearInterval(id);
    };
  }, [transport]);

  if (error)
    return (
      <div className="duet">
        <p className="duet-msg error">This show could not load: {error}</p>
      </div>
    );
  const st = transport?.state ?? { playing: false, time: 0, duration: 0, epoch: 0 };
  const title = loaded?.show.title ?? "Loading…";
  const toggleAddon = (a: AddonSpec) => {
    if (!transport) return;
    const next = !activeAddons[a.id];
    transport.setLayerGain(a.id, next ? (a.gain ?? 0.65) : 0);
    setActiveAddons((prev) => ({ ...prev, [a.id]: next }));
  };
  const params = new URLSearchParams(window.location.search);
  const exportMode = params.get("export") === "1";
  const thumbMode = params.get("thumb") === "1";
  const showBacking = !thumbMode && Boolean(activeAddons["acapella"]) && Boolean(loaded?.backing.length);
  return (
    <div className={`duet${exportMode ? " export-video" : ""}${thumbMode ? " export-thumb" : ""}`}>
      <header className="duet-top">
        <span className="wordmark">Chimera</span>
        <span className="duet-title">{title}</span>
        {loaded?.show.addons?.length ? (
          <div className="duet-addons">
            <span className="duet-addon-base">4 Vocals</span>
            {loaded.show.addons.map((a) => {
              const on = Boolean(activeAddons[a.id]);
              return (
                <button
                  key={a.id}
                  className={`addon-btn${on ? " on" : ""}`}
                  style={a.color ? ({ "--addon-col": a.color } as React.CSSProperties) : undefined}
                  aria-pressed={on}
                  onClick={() => toggleAddon(a)}
                >
                  <span className="addon-dot" />
                  {a.label}
                  <span className="addon-state">{on ? "ON" : "OFF"}</span>
                </button>
              );
            })}
          </div>
        ) : null}
      </header>
      <div className={`duet-stage${showBacking ? " has-backing" : ""}`}>
        <main className="duet-heads" style={{ "--voices": loaded?.voices.length ?? 2 } as React.CSSProperties}>
          {loaded && transport ? loaded.voices.map((v, i) => <Head key={`lead-${i}`} index={i} isLead={true} name={v.name} role={v.role} track={v.track} words={v.words} color={v.color} style={v.style} show={loaded.show} transport={transport} readouts={true} facing={i >= Math.ceil(loaded.voices.length / 2) ? -1 : 1} />) : <p className="duet-msg">Loading the song…</p>}
        </main>
        {showBacking && loaded && transport ? (
          <aside className="duet-backing" style={{ "--backing": loaded.backing.length } as React.CSSProperties}>
            {loaded.backing.map((v, i) => (
              <Head key={`back-${i}`} index={i} isLead={false} name={v.name} role={v.role} track={v.track} words={v.words} color={v.color} style={v.style} show={loaded.show} transport={transport} readouts={false} facing={-1} />
            ))}
          </aside>
        ) : null}
      </div>
      <footer className="duet-bar">
        <button className="primary large" disabled={!loaded} onClick={() => (st.playing ? transport?.pause() : transport?.play())}>
          {st.playing ? "Pause" : st.duration > 0 && st.time >= st.duration - 0.05 ? "Again" : "Play"}
        </button>
        <span className="duet-time">
          {clock(st.time)} / {clock(st.duration)}
        </span>
        {loaded?.show.sections?.length ? (
          <div style={{ display: "flex", gap: "6px", flexWrap: "wrap" }}>
            {loaded.show.sections.map((s) => (
              <button key={s.label} className="chip" onClick={() => transport?.seek(s.time)}>
                {s.label}
              </button>
            ))}
          </div>
        ) : null}
        <input
          type="range"
          aria-label="Position in the song"
          min={0}
          max={st.duration || 1}
          step={0.1}
          value={st.time}
          disabled={!loaded}
          onChange={(e) => transport?.seek(Number(e.target.value))}
          style={{ "--pos": `${st.duration ? (100 * st.time) / st.duration : 0}%` } as React.CSSProperties}
        />
      </footer>
    </div>
  );
}

const FAIRY_TAGS = ["ENDING FAIRY ♡", "ENDING FAIRY ✦", "ENDING FAIRY ★", "ENDING FAIRY ♡"] as const;

/** one voice's head; the right half turns to face the left half */
function Head(props: { index: number; isLead: boolean; name: string; role?: string; track: TeleTrack; words: SungWords | null; color?: string; style?: HeadStyle; show: ShowFile; transport: Transport; readouts?: boolean; facing: 1 | -1 }) {
  const { index, isLead, track, show, transport, words } = props;
  const feedRef = useRef<HeadFeed | null>(null);
  const fairyHoldRef = useRef<number | null>(null);
  // the syllable at the mouth, written on the side the face looks to
  const overlayRef = useRef<OverlayFn | undefined>(undefined);
  if (words && !overlayRef.current) overlayRef.current = mouthWords(() => wordAt(words, transport.time()), props.color ?? V.green, props.facing);
  const fairyStart = isLead && show.endingFairy ? show.endingFairy.start + index * 0.45 : null;
  if (!feedRef.current) {
    const model = getModel(track.body, track.sampleRate);
    const beatStep = (t: number) => {
      if (!show.bpm) return -1;
      const s = Math.floor(((t - (show.downbeat ?? 0)) * show.bpm * 4) / 60);
      return s < 0 ? -1 : s % 16;
    };
    const winkSide: 1 | -1 = index % 2 === 0 ? 1 : -1;
    const tiltDir = index % 2 === 0 ? 1 : -1;
    const endingFairy = fairyStart !== null
      ? (): EndingFairyState | null => {
          const t = transport.time();
          if (t < fairyStart) {
            fairyHoldRef.current = null;
            return null;
          }
          // Keep smooth real-time animation even after the song reaches its end
          const nowSec = performance.now() / 1000;
          if (fairyHoldRef.current === null) fairyHoldRef.current = nowSec - (t - fairyStart);
          const el = transport.isPlaying ? t - fairyStart : Math.max(t - fairyStart, nowSec - fairyHoldRef.current);
          const ramp = Math.min(1, el / 0.8);
          // Periodic cute K-pop camera wink (hits at ~1.3s, repeats every ~3.4s)
          const cycle = (el - 1.0) % 3.4;
          let wink = 0;
          if (el >= 1.0 && cycle >= 0 && cycle < 0.65) {
            wink = Math.sin((cycle / 0.65) * Math.PI) ** 0.55;
          }
          // Playful double-wink for Dahye (index 2)
          if (index === 2 && el >= 1.8 && cycle >= 0.72 && cycle < 1.15) {
            wink = Math.max(wink, Math.sin(((cycle - 0.72) / 0.43) * Math.PI) ** 0.6);
          }
          const isFullBody = show.endingFairy?.pose === "hip-waist";
          // Keep bodies straight-up upright in full-body pose (gentle head tilt only for close-up)
          const tilt = isFullBody ? 0 : tiltDir * ramp * (0.10 + 0.03 * Math.sin(el * 1.9 + index));
          // Classic post-dance breathing pant nod
          const breath = ramp * (isFullBody ? 0.02 : 0.045) * Math.sin(el * 4.4 + index * 0.9);
          return {
            active: true,
            elapsed: el,
            wink,
            winkSide,
            tilt,
            breath,
            smile: ramp * 0.95,
            color: props.color ?? V.pink,
            tag: FAIRY_TAGS[index % FAIRY_TAGS.length],
            pose: show.endingFairy?.pose ?? "closeup",
            figurine: isFullBody ? Math.min(1, el / 0.95) : 0,
            hipSide: 1,
          };
        }
      : undefined;
    feedRef.current = {
      model,
      view: VIEW,
      maxDpr: 2,
      facing: props.facing,
      style: props.style,
      endingFairy,
      frame: () => {
        const t = transport.time();
        const i = track.indexAt(t);
        const msg = track.message(i, beatStep(t));
        // paused: the head keeps its shape, the voice and the face come to rest
        if (!transport.isPlaying) return { tele: null, artic: VoiceModel.articFromArray(msg.t.artic), epoch: transport.epoch };
        return { tele: msg, artic: VoiceModel.articFromArray(msg.t.artic), epoch: transport.epoch };
      },
    };
  }
  const showReadouts = props.readouts ?? true;
  const inFairy = fairyStart !== null && transport.time() >= fairyStart;
  return (
    <Screen className={`duet-head${inFairy ? " ending-fairy" : ""}`} focus title={props.name} sub={props.role ?? ""} label={`${props.name} voice in 3D`}>
      <AnatomyView3D feed={feedRef.current} readouts={showReadouts} showFormants={showReadouts} overlay={overlayRef.current} />
    </Screen>
  );
}
