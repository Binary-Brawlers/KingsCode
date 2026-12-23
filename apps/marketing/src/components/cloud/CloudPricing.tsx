"use client";

import { useInView } from "framer-motion";
import { useEffect, useRef, useState, type ReactNode } from "react";
import {
  PRICES_CHECKED,
  PRO_PRICE,
  REGIONS,
  SIZES,
  STARTER,
  estimate,
  formatDollars,
  formatMemory,
  formatNaira,
  type AppSize,
  type RegionId,
} from "@/lib/cloud";
import { Picker } from "./Picker";

/* A number whose digits roll to their next value, like a counter. */
function Rolling({ value }: { value: string }) {
  return (
    <span className="rolling">
      <span className="sr-only">{value}</span>
      <span aria-hidden="true">
        {[...value].map((char, i) => {
          // Key from the right, so digits keep their place as the number grows.
          const key = value.length - i;
          return /\d/.test(char) ? (
            <span className="rolling-digit" key={key}>
              {char}
              <i style={{ transform: `translateY(${-Number(char)}em)` }}>
                {Array.from({ length: 10 }, (_, n) => (
                  <b key={n}>{n}</b>
                ))}
              </i>
            </span>
          ) : (
            <span key={key}>{char}</span>
          );
        })}
      </span>
    </span>
  );
}

const PARTS = {
  memory: "Memory",
  vcpu: "Processor",
  storage: "Storage",
  traffic: "Traffic",
} as const;

export function CloudPricing() {
  const [size, setSize] = useState<AppSize>(STARTER);
  const { parts, total, exact } = estimate(size);
  // The price rolls up from zero the first time it comes into view.
  const price = useRef<HTMLDivElement>(null);
  const seen = useInView(price, { once: true, amount: 0.5 });
  const [waiting, setWaiting] = useState(false);
  useEffect(() => {
    const below = price.current!.getBoundingClientRect().top > window.innerHeight;
    setWaiting(below && !window.matchMedia("(prefers-reduced-motion: reduce)").matches);
  }, []);
  const rolled = seen || !waiting;
  const change =
    <K extends keyof AppSize>(key: K) =>
    (value: AppSize[K]) =>
      setSize((current) => ({ ...current, [key]: value }));
  /** What choosing this instead would do to the total. */
  const difference =
    <K extends keyof AppSize>(key: K) =>
    (value: AppSize[K]) => {
      if (value === size[key]) return "Selected";
      const change = Math.round((estimate({ ...size, [key]: value }).total - total) * 100) / 100;
      if (change === 0) return "Same price";
      return `${change > 0 ? "+" : "−"}${formatDollars(Math.abs(change))}`;
    };

  return (
    <section className="cloud-pricing" id="pricing" aria-labelledby="cloud-pricing-title">
      <div className="cloud-wide">
        <h2 id="cloud-pricing-title" className="sr-only">
          What an app costs
        </h2>
        <p className="cloud-sentence" data-in="">
          An app with{" "}
          <Picker
            label="Memory"
            value={size.memory}
            options={SIZES.memory}
            format={formatMemory}
            note={difference("memory")}
            onChange={change("memory")}
          />{" "}
          of memory,{" "}
          <Picker
            label="Processors"
            value={size.vcpu}
            options={SIZES.vcpu}
            format={(n) => (n === 1 ? "one processor" : `${n} processors`)}
            note={difference("vcpu")}
            onChange={change("vcpu")}
          />
          ,{" "}
          <Picker
            label="Storage"
            value={size.storage}
            options={SIZES.storage}
            format={(n) => `${n} GB`}
            note={difference("storage")}
            onChange={change("storage")}
          />{" "}
          of storage and{" "}
          <Picker
            label="Traffic to visitors"
            value={size.traffic}
            options={SIZES.traffic}
            format={(n) => `${n} GB`}
            note={difference("traffic")}
            onChange={change("traffic")}
          />{" "}
          of traffic in{" "}
          <Picker<RegionId>
            label="Region"
            value={size.region}
            options={Object.keys(REGIONS) as RegionId[]}
            format={(id) => REGIONS[id].label}
            note={difference("region")}
            onChange={change("region")}
          />{" "}
          costs
        </p>

        <div className="cloud-total" role="status" ref={price}>
          <strong>
            <Rolling value={formatDollars(rolled ? total : 0)} />
          </strong>
          <p>
            for 30 days, about{" "}
            <b>
              <Rolling value={formatNaira(rolled ? exact : 0)} />
            </b>
            .
          </p>
        </div>

        <div className="cloud-parts" data-in="">
          {(Object.keys(PARTS) as (keyof typeof PARTS)[]).map((key) => (
            <div key={key} style={{ flexGrow: Math.max(parts[key] / total, 0.09) }}>
              <i />
              <span>{PARTS[key]}</span>
              <b>{formatDollars(parts[key])}</b>
            </div>
          ))}
        </div>
        <p className="cloud-small">
          Preview prices, checked {PRICES_CHECKED}. The price on your approval card is always the
          one you pay.
        </p>
      </div>

      <Plans />
    </section>
  );
}

const ROWS: readonly [string, ReactNode, ReactNode, ReactNode][] = [
  ["Websites online at once", "3", "10", "50"],
  ["Website updates a month", "30", "100", "500"],
  ["Apps with a server and databases", "Not included", "Pay for each", "Pay for each"],
  ["Your own domain", "Not included", "Not included", "3 for each app"],
  ["Priority email support", "Not included", "Not included", "Included"],
];

function Plans() {
  const [yearly, setYearly] = useState(false);
  const price = yearly ? PRO_PRICE.yearly : PRO_PRICE.monthly;
  return (
    <div className="cloud-wide cloud-plans" id="plans">
      <h2 data-in="">Start free. Pay when you need a server.</h2>
      {/* Phones show this as a grid, which drops the implied table roles; name them. */}
      <div className="cloud-table" data-in="">
        <table role="table">
          <thead role="rowgroup">
            <tr role="row">
              <td role="cell" />
              <th scope="col" role="columnheader">
                Free
                <strong>$0</strong>
                <small>No top-up needed</small>
              </th>
              <th scope="col" role="columnheader">
                Pay as you go
                <strong>By size</strong>
                <small>Starts with your first top-up</small>
              </th>
              <th scope="col" role="columnheader">
                Pro
                <strong>
                  <Rolling value={`$${price}`} />
                </strong>
                <small>
                  a {yearly ? "year" : "month"}, about {formatNaira(price)}
                </small>
                <button
                  type="button"
                  className="cloud-switch"
                  role="switch"
                  aria-checked={yearly}
                  onClick={() => setYearly(!yearly)}
                >
                  <i /> Pay yearly
                </button>
                <em>Opening soon</em>
              </th>
            </tr>
          </thead>
          <tbody role="rowgroup">
            {ROWS.map(([name, ...cells]) => (
              <tr key={name} role="row">
                <th scope="row" role="rowheader">
                  {name}
                </th>
                {cells.map((cell, i) => (
                  <td key={i} role="cell" data-none={cell === "Not included"}>
                    {cell}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <p className="cloud-small">
        Hosting for apps and databases is paid separately on every plan. Free website updates come
        from a monthly allowance shared by everyone on KingsCode Cloud.
      </p>
    </div>
  );
}
