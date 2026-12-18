"use strict";

// A small, deterministic vocabulary for the static site. Each row is prefix-free.
// The model-free example and Qwen share the interval and finite-length rules.
const demoCodec = (() => {
  const rows = [
    ["清晨，", "傍晚，", "雨后，", "入夜时，", "天亮前，", "黄昏时，", "午后，", "日落前，"],
    ["河边的", "岸上的", "远处的", "小镇的", "山间的", "村外的", "林中的", "湖边的"],
    ["小路", "石桥", "屋顶", "树梢", "木屋", "台阶", "长椅", "小径"],
    ["笼在", "隐在", "浸在", "藏在", "融在", "沐浴在", "沉在", "掩在"],
    ["薄雾里。", "微光中。", "细雨里。", "烟雨里。", "水汽中。", "雾气里。", "云影下。", "柔光里。"],
    ["她", "我们", "孩子们", "旅人", "两个少年", "一对老人", "行人", "几个学生"],
    ["沿着河岸", "顺着石阶", "穿过树林", "绕过山坡", "迎着微风", "沿着小路", "经过村口", "踏着落叶"],
    ["慢慢走远。", "往前走。", "向北走去。", "走向渡口。", "朝村子走去。", "继续赶路。", "一路向西。", "走进小镇。"],
  ];
  const weights = [16, 12, 10, 8, 6, 5, 4, 3];
  const total = 64n;
  const engine = "browser-phrases-v1";
  const defaults = {context: "", precision: 26, max_tokens: 512, topk: 8, temperature: 1};
  const ratio = (a, b) => Number((a << 53n) / b) / 2 ** 53;
  const ceil = (a, b) => (a + b - 1n) / b;
  const binary = (a, size) => a.toString(2).padStart(size, "0");

  function preview(a, b, den, precision) {
    for (let depth = precision; ; depth *= 2) {
      const scale = 1n << BigInt(depth);
      const first = binary(a * scale / den, depth);
      const last = binary((b * scale - 1n) / den, depth);
      if (first === last) continue;
      let k = 0;
      while (first[k] === last[k]) k++;
      return {lower_bits: first, upper_bits: last, prefix: first.slice(0, k),
        low: ratio(a, den), high: ratio(b, den)};
    }
  }

  function walk(n, bits, input, emit) {
    const sending = bits !== null;
    let a = 0n, b = 1n, den = 1n, known = "", text = "";
    for (let i = 0; i < defaults.max_tokens; i++) {
      const offset = known.length;
      const suffix = sending ? bits.slice(offset) : null;
      const scale = 1n << BigInt(n - offset);
      const span = b - a;
      const numerator = sending ? BigInt("0b" + suffix) * den - a * scale : 0n;
      const denominator = span * scale;
      const row = i % rows.length, D = den * total;
      let edge = 0n, left, right, selected = -1;
      const candidates = rows[row].map((piece, j) => {
        const l = edge, r = edge += BigInt(weights[j]);
        const L = a * total + span * l, U = a * total + span * r;
        const hit = sending ? numerator * total < r * denominator : input.startsWith(piece, text.length);
        if (selected < 0 && hit) {
          selected = j;
          left = L;
          right = U;
        }
        const p = weights[j] / Number(total);
        return {id: row * 8 + j, text: piece, rank: j + 1, left: Number(l) / 64,
          right: Number(r) / 64, width: p, share: p, p_model: p, p_adjusted: p,
          ...preview(L, U, D, defaults.precision)};
      });
      if (selected < 0) throw Error("演示词表无法识别第 " + (i + 1) + " 个词元，请检查文本与位数。");
      const before = {suffix_low: ratio(a, den), suffix_high: ratio(b, den)};
      const chosen = candidates[selected];
      text += chosen.text;
      const common = chosen.prefix;
      const factor = 1n << BigInt(common.length);
      const head = BigInt("0b" + (common || "0"));
      den = D;
      a = left * factor - head * den;
      b = right * factor - head * den;
      known += common;
      let tail = "";
      const m = n - known.length;
      if (m <= 0) {
        if (a !== 0n || known.slice(n).includes("1")) throw Error("补零与消息长度不一致。");
        known = known.slice(0, n);
      } else {
        const grid = 1n << BigInt(m);
        const lo = ceil(a * grid, den), stop = ceil(b * grid, den);
        if (lo >= stop) throw Error("这个区间内没有符合约定位数的消息。");
        if (lo + 1n === stop) {
          tail = binary(lo, m);
          known += tail;
        }
      }
      if (emit) emit({type: "step", kind: "arithmetic", step: i + 1, unit: true, a: 0, b: 1,
        ...before, offset, candidates, selected, text_so_far: text, recovered_so_far: known,
        upper_bits: chosen.upper_bits, lower_bits: chosen.lower_bits, prefix: known.slice(offset),
        count: known.length - offset, tail, next_low: ratio(a, den), next_high: ratio(b, den),
        window_bits: suffix, window_value: sending ? ratio(numerator, denominator) : null});
      if (known.length === n) {
        if (!sending && text !== input) throw Error("消息已还原，但文字中仍有多余内容，请核对位数。");
        return {text, bits: known, tokens: i + 1};
      }
    }
    throw Error("已达演示词元上限。");
  }

  function run(mode, value, n, emit) {
    if (!Number.isInteger(n) || n < 1 || n > 512) throw Error("在线演示支持 1 至 512 位消息。");
    const start = performance.now(), sending = mode === "encode";
    const protocol = {...defaults, engine, raw_bits: n, framing: "none; public bit length",
      canonical_layout: "canonical-unit-original-order-v2"};
    emit({type: "start", mode, protocol, source_bits: sending ? value : null});
    const result = walk(n, sending ? value : null, sending ? null : value, emit);
    if (sending && walk(n, null, result.text).bits !== value) throw Error("逐位核对失败。");
    emit({...result, type: "result", mode, protocol,
      packet: {schema: "stegolab.packet", version: 2, protocol, text: result.text},
      seconds: (performance.now() - start) / 1000});
  }
  return {run, engine, defaults};
})();
