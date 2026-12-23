"use client";

import { useInView } from "framer-motion";
import { useEffect, useRef, useState } from "react";
import { WALLET_MOMENTS, formatDollars, formatNaira, walletAt } from "@/lib/cloud";

/*
 * Thirty days of one wallet, one bar a day. Drag across the month to see what
 * each day costs: level for weeks, up at a top-up, down at the renewal.
 */
const DAYS = 30;
const PEAK = Math.max(...WALLET_MOMENTS.map(({ balance }) => balance));
const EVENTS = new Set([0, 26, 27, 29]);

export function CloudWallet() {
  const section = useRef<HTMLElement>(null);
  const seen = useInView(section, { once: true, amount: 0.55 });
  const [day, setDay] = useState(0);
  const touched = useRef(false);
  const moment = walletAt(day);

  // Play the month through once, until the visitor takes over.
  useEffect(() => {
    if (!seen || touched.current) return;
    if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
    let next = 0;
    const timer = window.setInterval(() => {
      if (touched.current || next >= DAYS) return window.clearInterval(timer);
      setDay(++next);
    }, 230);
    return () => window.clearInterval(timer);
  }, [seen]);

  return (
    <section
      className="cloud-wallet"
      id="wallet"
      ref={section}
      aria-labelledby="cloud-wallet-title"
    >
      <div className="cloud-wide cloud-wallet-head" data-in="">
        <h2 id="cloud-wallet-title">You always know what’s next.</h2>
        <p>
          Cloud runs on a wallet you fill in advance. It can’t go below zero, so there’s never a
          bill waiting at the end of the month.
        </p>
      </div>

      <div className="cloud-month" data-in="">
        {Array.from({ length: DAYS + 1 }, (_, i) => (
          <i
            key={i}
            aria-hidden="true"
            data-event={EVENTS.has(i)}
            data-past={i <= day}
            data-now={i === day}
            style={{
              height: `${(walletAt(i).balance / PEAK) * 100}%`,
              transitionDelay: `${i * 16}ms`,
            }}
          />
        ))}
        <input
          type="range"
          min={0}
          max={DAYS}
          step={1}
          value={day}
          aria-label="Day of the month"
          aria-valuetext={`Day ${day}. ${formatDollars(moment.balance)} in the wallet. ${moment.title}`}
          onPointerDown={() => {
            touched.current = true;
          }}
          onKeyDown={() => {
            touched.current = true;
          }}
          onChange={(event) => {
            touched.current = true;
            setDay(Number(event.target.value));
          }}
        />
      </div>

      <div className="cloud-wide cloud-wallet-read">
        <p className="cloud-day">Day {day}</p>
        <p className="cloud-balance">
          {formatDollars(moment.balance)}
          <small>about {formatNaira(moment.balance)}</small>
        </p>
        <div className="cloud-moment" key={moment.day}>
          <h3>{moment.title}</h3>
          <p>{moment.detail}</p>
        </div>
      </div>
    </section>
  );
}
