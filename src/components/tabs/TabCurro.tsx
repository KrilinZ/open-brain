/* eslint-disable */
// @ts-nocheck
// ── TAB CURRO ────────────────────────────────────────────────────────────
// Pantalla para hablar con CURRO, el agente de tareas de Simón (el Mac Intel).
// El mensaje viaja por IPC → main de Open Brain → API de control de Simón
// (Tailscale/LAN, token en ~/.openbrain-curro.json; nunca en el renderer).
// Curro ejecuta de verdad (bash, ficheros, SSH, LINKBUILDER…), así que las
// respuestas pueden tardar minutos: la pantalla lo deja claro mientras trabaja.
import { useEffect, useRef, useState } from "react";
import { motion } from "framer-motion";
import { Hammer, Send, Square, Circle } from "lucide-react";

type Msg = { role: "user" | "assistant"; content: string; error?: boolean; ts: number };

const HISTORY_KEY = "curro-chat-history";

export function TabCurro({ ctx }: { ctx: any }) {
  const [messages, setMessages] = useState<Msg[]>(() => {
    try { return JSON.parse(localStorage.getItem(HISTORY_KEY) || "[]"); } catch { return []; }
  });
  const [input, setInput] = useState("");
  const [working, setWorking] = useState(false);
  const [health, setHealth] = useState<"ok" | "down" | "checking">("checking");
  const [elapsed, setElapsed] = useState(0);
  const scrollRef = useRef<HTMLDivElement>(null);
  const timerRef = useRef<any>(null);

  // salud del Intel al entrar y cada 30s
  useEffect(() => {
    let alive = true;
    const check = async () => {
      try {
        const r = await window.antigravity?.curroHealth?.();
        if (alive) setHealth(r?.ok ? "ok" : "down");
      } catch { if (alive) setHealth("down"); }
    };
    check();
    const iv = setInterval(check, 30000);
    return () => { alive = false; clearInterval(iv); };
  }, []);

  // autoscroll + persistencia
  useEffect(() => {
    scrollRef.current?.scrollTo({ top: scrollRef.current.scrollHeight, behavior: "smooth" });
    try { localStorage.setItem(HISTORY_KEY, JSON.stringify(messages.slice(-100))); } catch {}
  }, [messages]);

  const send = async () => {
    const text = input.trim();
    if (!text || working) return;
    setInput("");
    setMessages((m) => [...m, { role: "user", content: text, ts: Date.now() }]);
    setWorking(true);
    setElapsed(0);
    timerRef.current = setInterval(() => setElapsed((e) => e + 1), 1000);
    try {
      const r = await window.antigravity?.curroSend?.(text);
      if (r?.ok) {
        setMessages((m) => [...m, { role: "assistant", content: r.result || "(sin respuesta)", ts: Date.now() }]);
      } else {
        setMessages((m) => [...m, { role: "assistant", content: "⚠️ " + (r?.error || "Curro no respondió (¿Intel apagado o sin red?)"), error: true, ts: Date.now() }]);
      }
    } catch (e: any) {
      setMessages((m) => [...m, { role: "assistant", content: "⚠️ " + (e?.message || "error hablando con Curro"), error: true, ts: Date.now() }]);
    } finally {
      clearInterval(timerRef.current);
      setWorking(false);
    }
  };

  const onKeyDown = (e: any) => { if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); send(); } };
  const fmtElapsed = (s: number) => (s < 60 ? `${s}s` : `${Math.floor(s / 60)}m ${s % 60}s`);

  return (
    <div className="flex flex-col h-full max-w-3xl mx-auto w-full">
      {/* ── Barra superior ── */}
      <div className="flex items-center justify-between gap-3 shrink-0 pb-3">
        <div className="flex items-center gap-2">
          <Hammer className="w-5 h-5 text-amber-400" />
          <h2 className="text-sm font-black tracking-widest text-slate-200 uppercase">Curro · Simón</h2>
        </div>
        <div className="flex items-center gap-2 text-[9px] font-black tracking-widest"
          style={{ color: health === "ok" ? "#34d399" : health === "down" ? "#f87171" : "#64748b" }}>
          <Circle className="w-2 h-2" fill="currentColor" />
          {health === "ok" ? "INTEL EN LÍNEA" : health === "down" ? "INTEL SIN CONEXIÓN" : "COMPROBANDO…"}
        </div>
      </div>

      {/* ── Mensajes ── */}
      <div ref={scrollRef} className="flex-1 overflow-y-auto flex flex-col gap-4 pr-1">
        {messages.length === 0 && (
          <div className="flex-1 flex flex-col items-center justify-center text-center py-16">
            <motion.div animate={{ rotate: [0, -12, 0, 12, 0] }} transition={{ duration: 2.5, repeat: Infinity }}>
              <Hammer className="w-14 h-14 text-amber-400/80" />
            </motion.div>
            <p className="text-slate-400 text-sm font-bold mt-4">Dale trabajo a Curro</p>
            <p className="text-slate-600 text-[11px] mt-1 max-w-sm">
              Curro es el agente de tareas de Simón en el Mac Intel: ejecuta comandos, toca ficheros,
              entra a tus VPS, usa LINKBUILDER… Pídele cosas reales. Las tareas largas pueden tardar minutos.
            </p>
          </div>
        )}

        {messages.map((m, i) => (
          <motion.div key={i} initial={{ opacity: 0, y: 6 }} animate={{ opacity: 1, y: 0 }}
            className={`flex ${m.role === "user" ? "justify-end" : "justify-start"}`}>
            <div className={`max-w-[85%] rounded-2xl px-4 py-2.5 text-[13px] leading-relaxed ${m.role === "user" ? "text-white" : "text-slate-200"}`}
              style={m.role === "user"
                ? { background: "linear-gradient(135deg,rgba(251,191,36,0.22),rgba(249,115,22,0.18))", border: "1px solid rgba(251,191,36,0.25)" }
                : { background: "rgba(255,255,255,0.03)", border: `1px solid ${m.error ? "rgba(244,63,94,0.3)" : "rgba(255,255,255,0.07)"}` }}>
              <div className="whitespace-pre-wrap break-words">{m.content}</div>
            </div>
          </motion.div>
        ))}

        {working && (
          <motion.div initial={{ opacity: 0 }} animate={{ opacity: 1 }} className="flex justify-start">
            <div className="rounded-2xl px-4 py-2.5 text-[12px] text-amber-300/90 flex items-center gap-2"
              style={{ background: "rgba(251,191,36,0.06)", border: "1px solid rgba(251,191,36,0.2)" }}>
              <motion.span animate={{ rotate: [0, -15, 0, 15, 0] }} transition={{ duration: 1.2, repeat: Infinity }}>
                <Hammer className="w-3.5 h-3.5" />
              </motion.span>
              Curro está currando… {fmtElapsed(elapsed)} (las tareas reales tardan)
            </div>
          </motion.div>
        )}
      </div>

      {/* ── Input ── */}
      <div className="shrink-0 pt-3">
        <div className="flex items-end gap-2 rounded-2xl p-2" style={{ background: "rgba(255,255,255,0.03)", border: "1px solid rgba(251,191,36,0.18)" }}>
          <textarea
            value={input} onChange={(e) => setInput(e.target.value)} onKeyDown={onKeyDown}
            rows={1} placeholder="Dile a Curro qué hacer…  (Enter envía · Shift+Enter salto)"
            disabled={working}
            className="flex-1 bg-transparent resize-none outline-none text-[13px] text-slate-200 placeholder:text-slate-600 px-2 py-1.5 max-h-32 disabled:opacity-50"
            style={{ minHeight: "38px" }}
          />
          <button onClick={send} disabled={!input.trim() || working}
            className="p-2.5 rounded-xl text-white shrink-0 disabled:opacity-30"
            style={{ background: "linear-gradient(135deg,#fbbf24,#f97316)" }} title="Enviar a Curro">
            {working ? <Square className="w-4 h-4" /> : <Send className="w-4 h-4" />}
          </button>
        </div>
        <p className="text-[9px] text-slate-600 mt-1.5 px-1">
          Conectado al Mac Intel por Tailscale · las acciones con efectos respetan los permisos de Curro
        </p>
      </div>
    </div>
  );
}
