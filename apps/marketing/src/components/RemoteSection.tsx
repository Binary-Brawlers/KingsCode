"use client";

import { useEffect, useRef, useState, type CSSProperties } from "react";
import { setSiteAct } from "@/lib/bot-act";
import { glide } from "@/lib/glide";
import { useNear } from "@/lib/near";
import { approvedAt, castlesAt, MOMENTS, momentAt, passedAt, progressOf, readRide, rideAt, riderAt, scanAt, screenAt, wordsAt } from "@/lib/ride";
import type { BotAct } from "./KingsBot";
import { PhoneMock } from "./PhoneMock";

/*
 * Using KingsCode away from the computer it runs on. A train leaves the castle
 * behind; the phone on the table stays connected to it (see lib/ride.ts).
 */

const moments = [
  { name: "Scan to connect", detail: "KingsCode opens in your phone’s browser." },
  { name: "Approve requests", detail: "Tap to approve or decline. Your computer needs to stay on." },
  { name: "Switch between computers", detail: "Connect over Wi-Fi, or through Tailscale when you’re away." },
  { name: "Ask from Claude", detail: "Start a thread on your computer, or check how one is going." },
];
const acts: readonly (readonly [BotAct, BotAct])[] = [["Saluting", "Nodding"], ["Relaying", "Nodding"], ["Relaying", "Presenting"], ["Relaying", "Nodding"]];

const at = (x: number, y: number, w: number, h: number) => ({ "--x": x, "--y": y, "--w": w, "--h": h }) as CSSProperties;

function Ticket({ gold }: { gold?: boolean }) {
  return (
    <svg viewBox="0 0 24 14" data-gold={gold} aria-hidden="true">
      <path className="edge" d="M0 0h24v5h-2v4h2v5H0V9h2V5H0z" />
      <path className="paper" d="M1 1h22v3h-2v6h2v3H1v-3h2V4H1z" />
      <path className="print" d="M16 2h1v2h-1zM16 6h1v2h-1zM16 10h1v2h-1zM6 4h7v2H6zM6 8h5v2H6z" />
    </svg>
  );
}

function painter(stage: HTMLElement) {
  const one = (selector: string) => stage.querySelector<HTMLElement>(selector)!;
  const all = (selector: string) => [...stage.querySelectorAll<HTMLElement>(selector)];
  const clouds = one(".ride-clouds");
  const hills = one(".ride-hills");
  const fields = one(".ride-fields");
  const bank = one(".ride-bank");
  const own = one(".ride-castle");
  const glow = one(".ride-glow");
  const other = one(".ride-castle.red");
  const bot = one(".ride-bot");
  const letter = one(".ride-letter");
  const phone = one(".ride-phone");
  const pages = all(".phone-page");
  const status = one(".phone-status");
  const words = all(".ride-words");
  const tickets = all(".ride-tickets button");
  let view = readRide(stage);
  // Read once: asking for a size while painting makes the browser lay out the page again.
  let half = bot.offsetWidth / 2;

  // Most of what is on the page stays as it is from one frame to the next, and
  // only a real change is written: the phone is one still picture until then.
  const written = new Map<HTMLElement, string>();
  const changed = (element: HTMLElement, state: string) => {
    if (written.get(element) === state) return false;
    written.set(element, state);
    return true;
  };

  const slide = (element: HTMLElement, x: number, y = 0) => {
    element.style.transform = `translate3d(${x.toFixed(1)}px, ${y.toFixed(1)}px, 0)`;
  };
  // The castles are resized, not stretched, so their pixels stay crisp. Each is
  // drawn on its own hill: the castle is 146 squares of a picture 264 wide.
  const stand = (element: HTMLElement, { x, y, width }: { x: number; y: number; width: number }) => {
    const unit = width / 146;
    element.style.width = `${(264 * unit).toFixed(1)}px`;
    element.style.height = `${(190 * unit).toFixed(1)}px`;
    slide(element, x - 59 * unit, y - 130 * unit);
  };

  function paint(progress: number) {
    const ride = rideAt(progress);
    const passed = passedAt(ride, view.cell);
    slide(clouds, -passed.sky);
    slide(hills, -passed.hills);
    slide(fields, -passed.fields);
    slide(bank, -passed.bank);
    const castles = castlesAt(ride, view);
    stand(own, castles.own);
    const { x, y, width } = castles.own;
    glow.style.width = glow.style.height = `${(width * 1.7).toFixed(1)}px`;
    slide(glow, x - width * 0.35, y - width * 1.3);
    stand(other, castles.other);

    const rider = riderAt(progress, view);
    slide(bot, rider.x - half, rider.y - half);
    slide(letter, rider.x + 15 * view.cell, rider.y - 15 * view.cell);
    letter.style.opacity = Math.max(0, Math.min(1, progress * 7 - 1.9)).toFixed(3);

    const screen = screenAt(progress);
    // As on a real phone, the next screen slides up over the last, which sinks back.
    pages.forEach((page, i) => {
      const risen = i ? Math.max(0, Math.min(1, screen - i + 1)) : 1;
      const covered = Math.max(0, Math.min(1, screen - i));
      if (!changed(page, `${risen.toFixed(3)} ${covered.toFixed(3)}`)) return;
      page.style.transform = `translateY(${((1 - risen) * 101).toFixed(2)}%) scale(${(1 - covered * 0.07).toFixed(4)})`;
      page.style.opacity = (1 - covered * 0.6).toFixed(3);
      page.style.visibility = risen > 0 && covered < 1 ? "visible" : "hidden";
    });
    // Claude’s own app is light, so what lies over it turns dark: the bar at the foot as the
    // page slides in under it, and the clock once the page reaches the top.
    const under = `${screen > MOMENTS - 0.96} ${screen > MOMENTS - 0.05}`;
    if (changed(status, under)) {
      phone.toggleAttribute("data-light-home", screen > MOMENTS - 0.96);
      phone.toggleAttribute("data-light", screen > MOMENTS - 0.05);
    }
    const scan = scanAt(progress).toFixed(3);
    if (changed(pages[0].firstElementChild as HTMLElement, scan)) pages[0].style.setProperty("--scan", scan);
    const approved = approvedAt(progress);
    if (changed(phone, String(approved))) {
      phone.toggleAttribute("data-approved", approved);
      glow.toggleAttribute("data-busy", approved);
    }

    for (let i = 0; i < MOMENTS; i++) {
      const { shown, drift } = wordsAt(progress, i);
      const gold = Math.max(0, Math.min(1, (progress * MOMENTS - i - 0.12) / 0.24)).toFixed(3);
      if (changed(tickets[i], gold)) tickets[i].style.setProperty("--gold", gold);
      if (!changed(words[i], `${shown.toFixed(3)} ${drift.toFixed(3)}`)) continue;
      const { style } = words[i];
      style.visibility = shown > 0.01 ? "visible" : "hidden";
      style.opacity = shown.toFixed(3);
      style.transform = `translateY(${(-drift * (drift > 0 ? 10 : 20)).toFixed(1)}px)`;
    }
  }
  return { paint, measure: () => { view = readRide(stage); half = bot.offsetWidth / 2; } };
}

export function RemoteSection() {
  const track = useRef<HTMLDivElement>(null);
  const stage = useRef<HTMLDivElement>(null);
  const [reduced, setReduced] = useState(true);
  const [still, setStill] = useState(0);
  const [moment, setMoment] = useState(0);
  const [seen, setSeen] = useState(false);
  const [near, setNear] = useNear();
  const [beat, setBeat] = useState(0);

  useEffect(() => {
    const media = window.matchMedia("(prefers-reduced-motion: reduce)");
    const update = () => setReduced(media.matches);
    update();
    media.addEventListener("change", update);
    return () => media.removeEventListener("change", update);
  }, []);

  useEffect(() => {
    const { paint, measure } = painter(stage.current!);
    const show = (progress: number) => {
      paint(progress);
      setMoment(momentAt(progress));
    };
    const observer = new ResizeObserver(() => {
      measure();
      if (reduced) show(progressOf(still));
      else run?.refresh();
    });
    observer.observe(stage.current!);
    observer.observe(stage.current!.querySelector(".ride-phone")!);
    const run = glide(track.current!, stage.current!, (progress, distance, past) => {
      // The countryside is fetched only as it comes close.
      setNear((last) => last || distance < 2.2);
      if (reduced) return;
      show(progress);
      // Another section directs the bot as soon as this one has scrolled past.
      setSeen(distance < 0.6 && !past);
    });
    if (reduced) show(progressOf(still));
    return () => {
      observer.disconnect();
      run.stop();
    };
  }, [reduced, still]);

  useEffect(() => {
    setBeat(0);
    if (!seen) return;
    const timer = setInterval(() => setBeat((value) => value + 1), 4200);
    return () => clearInterval(timer);
  }, [seen, moment]);
  useEffect(() => {
    if (seen) setSiteAct(acts[moment][beat % 2]);
  }, [seen, moment, beat]);

  function visit(next: number) {
    if (reduced) return setStill(next);
    const range = track.current!.offsetHeight - stage.current!.offsetHeight;
    window.scrollTo({
      top: track.current!.getBoundingClientRect().top + window.scrollY + progressOf(next) * range,
      behavior: "smooth",
    });
  }

  return (
    <section id="anywhere" className="block-section ride" data-near={near}>
      <div className="ride-track" ref={track}>
        <div className="ride-stage" ref={stage} data-bar="page">
          <div className="ride-scene" aria-hidden="true">
            <i className="ride-stars" /><i className="ride-moon" />
            <div className="ride-clouds"><i /><i /><i /></div>
            <i className="ride-hills" />
            <i className="ride-glow" />
            <i className="ride-castle" />
            <i className="ride-castle red" />
            <i className="ride-fields" />
            <div className="ride-bank">
              <i className="ride-grass" />
              <i className="ride-platform" />
              <i className="ride-sign art" style={at(172, 160, 68, 120)} />
              {/* The line back to the castle runs beside the track. */}
              <svg className="ride-wire art" viewBox="0 0 1600 40" style={at(500, 124, 1600, 40)}>
                <path d={Array.from({ length: 10 }, (_, i) => `M${i * 160 + 16} 4q80 12 160 0`).join("")} />
              </svg>
              {Array.from({ length: 11 }, (_, i) => <i key={i} className="ride-pole art" style={at(500 + i * 160, 132, 32, 140)} />)}
            </div>
            <div className="ride-bot"><span className="build-pose" style={{ backgroundImage: "url(/site/pose-6.webp)" }} /></div>
            <i className="ride-letter" />
            <i className="ride-curtain" /><i className="ride-curtain right" />
            <i className="ride-rail" />
            <i className="ride-table" />
            <i className="ride-tea" />
            <i className="ride-stand" />
          </div>
          <div className="ride-frame" aria-hidden="true" />
          <PhoneMock />
          <div className="ride-copy">
            <h2>Use KingsCode <span>from your phone</span></h2>
            <div className="ride-tickets" role="group" aria-label="Steps">
              {moments.map(({ name }, i) => (
                <button key={name} type="button" aria-label={name} aria-current={i === moment ? "step" : undefined}
                  onClick={() => visit(i)}><Ticket /><Ticket gold /></button>
              ))}
            </div>
            <div className="ride-panels">
              {moments.map(({ name, detail }, i) => (
                <div key={name} className="ride-words" data-on={i === moment} inert={i !== moment}>
                  <h3>{name}</h3>
                  <p>{detail}</p>
                </div>
              ))}
            </div>
          </div>
        </div>
      </div>
    </section>
  );
}
