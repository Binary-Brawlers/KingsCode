import assert from "node:assert/strict";
import test from "node:test";
import { REGIONS, SIZES, STARTER, WALLET_MOMENTS, estimate, formatMemory, formatNaira, walletAt } from "./cloud.ts";

const cents = (value) => Math.round(value * 100);

test("prices match the dashboard's estimator to the cent", () => {
  const larger = { region: "weur", memory: 1024, vcpu: 2, storage: 10, traffic: 100 };
  assert.equal(cents(estimate(STARTER).total), 525);
  assert.equal(cents(estimate(larger).total), 3052);
  // The dashboard showed $69.92 with $33.00 of hourly backups.
  assert.ok(Math.abs(cents(estimate({ ...larger, region: "us-east" }).total) - 3692) <= 1);
});

test("the parts add up to the total for every size and region", () => {
  for (const region of Object.keys(REGIONS))
    for (const memory of SIZES.memory)
      for (const vcpu of SIZES.vcpu)
        for (const storage of SIZES.storage)
          for (const traffic of SIZES.traffic) {
            const size = { region, memory, vcpu, storage, traffic };
            const { parts, total, exact } = estimate(size);
            const sum = Object.values(parts).reduce((all, part) => all + cents(part), 0);
            assert.equal(sum, cents(total), JSON.stringify(size));
            assert.equal(cents(total), Math.ceil(exact * 100 - 1e-6), JSON.stringify(size));
          }
});

test("money and sizes are formatted for reading", () => {
  assert.equal(formatNaira(estimate(STARTER).exact), "₦7,230");
  assert.equal(formatMemory(512), "512 MB");
  assert.equal(formatMemory(2048), "2 GB");
});

test("the wallet example never goes below zero and holds between moments", () => {
  assert.ok(WALLET_MOMENTS.every(({ balance }) => balance >= 0));
  assert.equal(walletAt(0).day, 0);
  assert.equal(walletAt(20).day, 1);
  assert.equal(walletAt(28).day, 27);
  assert.equal(walletAt(30).day, 29);
});
