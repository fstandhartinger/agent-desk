// BUG-01 (#110383, review #110414): no value of a money setting may remove a cap or hide spend.
import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import { cfg } from '../src/config.js';
import { Limits } from '../src/limits.js';

const KEYS = ['DESK_DAILY_USD_CAP', 'DESK_VISION_CAP_USD_HOUR', 'DESK_VISION_PRICE_IN', 'DESK_VISION_PRICE_OUT'];
const saved = Object.fromEntries(KEYS.map((k) => [k, process.env[k]]));
const set = (k, v) => { if (v === undefined) delete process.env[k]; else process.env[k] = v; };
afterEach(() => { for (const k of KEYS) set(k, saved[k]); });

const INVALID = [undefined, '', '  ', '-1', '-5', 'NaN', 'abc', 'Infinity', '-Infinity', '1e309', '1e400', '1,5', '15 USD', '1_000', '１５'];

describe('daily spend cap (BUG-01)', () => {
  for (const v of INVALID) {
    it(`${JSON.stringify(v)} keeps the default cap of 15 and blocks a USD 1e6 balance`, () => {
      set('DESK_DAILY_USD_CAP', v);
      assert.equal(cfg.dailyCapUsd(), 15);
      const limits = new Limits();
      limits.addCost(1e6);
      assert.equal(limits.check('a', 'spend').ok, false);
    });
  }
  it('"0" is the kill switch: blocks at zero spend', () => {
    set('DESK_DAILY_USD_CAP', '0');
    assert.equal(cfg.dailyCapUsd(), 0);
    assert.equal(new Limits().check('a', 'spend').ok, false);
  });
  it('a valid value is used as given', () => {
    set('DESK_DAILY_USD_CAP', ' 7 ');
    assert.equal(cfg.dailyCapUsd(), 7);
    const limits = new Limits();
    limits.addCost(6.9);
    assert.equal(limits.check('a', 'spend').ok, true);
    limits.addCost(0.2);
    assert.equal(limits.check('a', 'spend').ok, false);
  });
  it('the cap is always a finite number >= 0, so /api/status never shows null', () => {
    for (const v of [...INVALID, '0', '7', '0x10']) {
      set('DESK_DAILY_USD_CAP', v);
      const cap = cfg.dailyCapUsd();
      assert.ok(Number.isFinite(cap) && cap >= 0, `${JSON.stringify(v)} -> ${cap}`);
      assert.equal(typeof JSON.parse(JSON.stringify({ cap })).cap, 'number');
    }
  });
});

describe('screen vision hourly cap and prices (A1, A2)', () => {
  it('an invalid hourly vision cap keeps 0.6; 0 stays a kill switch', () => {
    for (const v of INVALID) { set('DESK_VISION_CAP_USD_HOUR', v); assert.equal(cfg.visionCapUsdHour(), 0.6, JSON.stringify(v)); }
    set('DESK_VISION_CAP_USD_HOUR', '0');
    assert.equal(cfg.visionCapUsdHour(), 0);
    set('DESK_VISION_CAP_USD_HOUR', '1.2');
    assert.equal(cfg.visionCapUsdHour(), 1.2);
  });
  it('vision prices must be finite and > 0, otherwise the defaults', () => {
    for (const v of [...INVALID, '0']) {
      set('DESK_VISION_PRICE_IN', v); set('DESK_VISION_PRICE_OUT', v);
      assert.equal(cfg.visionPriceIn(), 0.75, JSON.stringify(v));
      assert.equal(cfg.visionPriceOut(), 3.75, JSON.stringify(v));
    }
    set('DESK_VISION_PRICE_IN', '1.5'); set('DESK_VISION_PRICE_OUT', '7.5');
    assert.equal(cfg.visionPriceIn(), 1.5);
    assert.equal(cfg.visionPriceOut(), 7.5);
  });
});
