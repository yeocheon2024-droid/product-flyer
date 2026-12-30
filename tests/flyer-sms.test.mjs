import assert from "node:assert/strict";
import test from "node:test";

import {
  buildDefaultSmsText,
  buildRecipientRows,
  buildSmsHref,
  chunkRecipients,
  smsBytes,
  uniquePhones,
} from "../src/features/marketing-flyer/flyerSms.js";
import { buildTemplateFromCatalog } from "../src/features/marketing-flyer/model.js";

const NOW = Date.parse("2026-12-30T03:00:00Z");

test("전단 설정값으로 주문 안내 문자 본문을 만든다", () => {
  const template = {
    contact: { phone: "010-7359-5544", hours: "평일 09:00-17:00" },
    backPage: {
      deliveryPolicies: [
        { type: "공산품 발주", days: "월요일-목요일", cutoffTime: "16:00", result: "다음날 배송" },
        { type: "야채 발주", days: "월요일-목요일", cutoffTime: "21:00", result: "다음날 배송" },
      ],
    },
  };
  const text = buildDefaultSmsText(template, "https://jiguorder.com/home/");
  assert.match(text, /^\(광고\) 지구농산 식자재 주문 안내/);
  assert.match(text, /공산품 16:00 \/ 야채 21:00/);
  assert.match(text, /https:\/\/jiguorder\.com\/home\//);
  assert.match(text, /010-7359-5544 \(평일 09:00-17:00\)/);
  assert.match(text, /원치 않으시면/);
  assert.ok(smsBytes(text) < 2000);
});

test("기본 전단 템플릿으로도 본문이 만들어진다", () => {
  const text = buildDefaultSmsText(buildTemplateFromCatalog([], {}), "https://jiguorder.com/home/");
  assert.match(text, /주문 마감/);
  assert.match(text, /견적·주문 상담/);
});

test("한글은 2byte 로 센다", () => {
  assert.equal(smsBytes("가a"), 3);
});

test("못 보내는 거래처는 사유를 붙이고 주문 기준으로 분류한다", () => {
  const customers = [
    { id: "1", name: "끊긴집", phone: "010-1111-2222", is_active: true, created_at: "2026-01-01" },
    { id: "2", name: "없는집", phone: "01033334444", is_active: true, created_at: "2026-12-20" },
    { id: "3", name: "유선", phone: "032-662-6900", is_active: true },
    { id: "4", name: "거부", phone: "01055556666", deal_sms_opt_out: true },
    { id: "5", name: "최근", notification_phone: "01077778888", phone: "032-1", is_active: true },
  ];
  const stats = new Map([
    ["1", { count: 3, lastOrderDate: "2026-11-01" }],
    ["5", { count: 1, lastOrderDate: "2026-12-29" }],
  ]);
  const rows = buildRecipientRows(customers, stats, NOW);
  assert.deepEqual(rows.map((r) => r.blocked), [null, null, "휴대폰 아님", "수신거부", null]);
  assert.deepEqual(rows.map((r) => r.segment), ["churn", "never", "never", "never", null]);
  assert.equal(rows[0].phone, "01011112222");
  assert.equal(rows[4].phone, "01077778888");
  assert.equal(rows[1].isNew, true);
  assert.equal(rows[0].isNew, false);
});

test("거래 통계가 없으면 주문 기준 분류를 하지 않는다", () => {
  const rows = buildRecipientRows([{ id: "1", name: "a", phone: "01011112222" }], null, NOW);
  assert.equal(rows[0].segment, null);
});

test("받는 곳을 묶음으로 나누고 문자앱 주소를 만든다", () => {
  const rows = Array.from({ length: 45 }, (_, i) => ({ id: String(i), phone: `0101234${String(i).padStart(4, "0")}` }));
  const chunks = chunkRecipients(rows, 20);
  assert.deepEqual(chunks.map((c) => c.rows.length), [20, 20, 5]);
  assert.equal(chunkRecipients(rows, 0).length, 1);
  assert.equal(chunkRecipients([{ id: "x", phone: "" }], 20).length, 0);

  assert.deepEqual(uniquePhones([{ phone: "0101" }, { phone: "0101" }, { phone: "0102" }]), ["0101", "0102"]);
  assert.equal(buildSmsHref(["0101", "0102"], "안내 1", "Android"), `sms:0101,0102?body=${encodeURIComponent("안내 1")}`);
  assert.equal(buildSmsHref(["0101"], "a", "iPhone"), "sms:/open?addresses=0101&body=a");
});
