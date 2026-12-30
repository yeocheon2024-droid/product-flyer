// 전단지 문자 발송 — 순수 로직 (2026-12-30)
//   홍보 전단(/promo) 편집 패널의 "전단지 문자 발송" 칸이 쓴다.
//   발송은 솔라피(서버)가 아니라 **휴대폰 문자앱을 여는 방식**(sms: 링크)이다 — 받는 번호와 본문이 채워진
//   문자 작성 화면이 뜨고, 보내기는 사람이 누른다. 전단 템플릿·저장 형식(model.js, draftStorage.js)은 건드리지 않는다.

export const SMS_MAX_BYTES = 2000;
export const SMS_GROUP_SIZES = [10, 20, 30, 50, 0]; // 0 = 전체를 한 번에
export const SMS_DEFAULT_GROUP_SIZE = 20;
/** 주문 끊김 / 주문 없음 판정 일수 — 수발주 관리자 거래처 화면(CHURN_DAYS)과 같은 기준 */
export const SMS_GAP_DAYS = 14;
export const SMS_NEW_CUSTOMER_DAYS = 30;
export const SMS_OPT_OUT_LINE = "안내 문자를 원치 않으시면 말씀해 주세요. 바로 빼드리겠습니다.";

/** 통신사 기준 바이트 — 한글 등 비ASCII 는 2byte */
export function smsBytes(text) {
  let n = 0;
  for (const ch of String(text || "")) n += ch.charCodeAt(0) > 0x7f ? 2 : 1;
  return n;
}

export function digitsOnly(value) {
  return String(value || "").replace(/\D/g, "");
}

/** 휴대폰 번호로 보이는지 (010 등 11자리 / 옛 01x 10자리) */
export function isMobileNumber(digits) {
  return /^01[016789]\d{7,8}$/.test(digits);
}

export function daysSince(iso, now = Date.now()) {
  if (!iso) return null;
  const t = Date.parse(iso);
  if (Number.isNaN(t)) return null;
  return Math.floor((now - t) / 86400000);
}

/** "16:00" → "16:00" (형식이 깨졌으면 빈 문자열) */
function cleanTime(value) {
  return /^\d{1,2}:\d{2}$/.test(String(value || "")) ? String(value) : "";
}

/**
 * 전단에 적힌 값(마감 시간·주문 주소·문의 전화)으로 주문 안내 문자 본문을 만든다.
 * @param {any} template 전단 템플릿
 * @param {string} orderSiteUrl 주문 사이트 주소
 */
export function buildDefaultSmsText(template, orderSiteUrl) {
  const policies = Array.isArray(template?.backPage?.deliveryPolicies) ? template.backPage.deliveryPolicies : [];
  const cutoffs = policies
    .map((policy) => {
      const time = cleanTime(policy?.cutoffTime);
      const label = String(policy?.type || "").replace(/\s*발주$/, "").trim();
      return time && label ? `${label} ${time}` : "";
    })
    .filter(Boolean);
  const days = String(policies[0]?.days || "").trim();
  const result = String(policies[0]?.result || "").trim();
  const phone = String(template?.contact?.phone || "").trim();
  const hours = String(template?.contact?.hours || "").trim();

  const lines = ["(광고) 지구농산 식자재 주문 안내", ""];
  if (cutoffs.length > 0) {
    lines.push("■ 주문 마감");
    lines.push(`· ${cutoffs.join(" / ")}`);
    if (days && result) lines.push(`· ${days} 마감 전 주문 → ${result}`);
    lines.push("");
  }
  if (orderSiteUrl) {
    lines.push("■ 주문 방법");
    lines.push("앱·웹에서 간편 주문");
    lines.push(orderSiteUrl);
    lines.push("");
  }
  if (phone) {
    lines.push("■ 견적·주문 상담");
    lines.push(hours ? `${phone} (${hours})` : phone);
    lines.push("");
  }
  lines.push(SMS_OPT_OUT_LINE);
  return lines.join("\n");
}

/**
 * 거래처 행 → 받는 곳 행. 못 보내는 이유(blocked)와 빠른 필터용 분류(segment)를 붙인다.
 * @param {any[]} customers customers 표 행
 * @param {Map<string, {count:number,lastOrderDate:string|null}>|null} stats 거래 통계 (없으면 null — 주문 기준 필터를 못 쓴다)
 */
export function buildRecipientRows(customers, stats, now = Date.now()) {
  return (customers || []).map((c) => {
    const phone = digitsOnly(c.notification_phone || c.phone);
    const optOut = c.deal_sms_opt_out === true;
    const active = c.is_active !== false;
    const blocked = optOut ? "수신거부" : !active ? "비활성" : !phone ? "번호 없음" : !isMobileNumber(phone) ? "휴대폰 아님" : null;
    const stat = stats ? stats.get(c.id) : undefined;
    const count = stat?.count ?? 0;
    const lastOrder = count > 0 ? stat?.lastOrderDate ?? null : null;
    const lastGap = daysSince(lastOrder, now);
    const age = daysSince(c.created_at, now);
    let segment = null;
    if (stats) {
      if (count > 0) {
        if (lastGap !== null && lastGap >= SMS_GAP_DAYS) segment = "churn";
      } else {
        segment = "never";
      }
    }
    return {
      id: String(c.id),
      name: String(c.name || c.id),
      repCode: c.assigned_sales_rep_code || null,
      phone: isMobileNumber(phone) ? phone : "",
      blocked,
      segment,
      isNew: age !== null && age <= SMS_NEW_CUSTOMER_DAYS,
      lastOrder,
      lastGap,
      orderCount: count,
    };
  });
}

/** 같은 번호를 쓰는 거래처가 여럿이면 문자앱에는 번호를 한 번만 넣는다 */
export function uniquePhones(rows) {
  return [...new Set((rows || []).map((r) => r.phone).filter(Boolean))];
}

/** 받는 곳을 묶음으로 나눈다. size 0 = 전체를 한 묶음 */
export function chunkRecipients(rows, size) {
  const list = (rows || []).filter((r) => r.phone);
  if (list.length === 0) return [];
  const step = Number(size) > 0 ? Number(size) : list.length;
  const out = [];
  for (let i = 0; i < list.length; i += step) out.push({ idx: out.length, rows: list.slice(i, i + step) });
  return out;
}

/** 아이폰은 sms:/open?addresses= 형식, 안드로이드는 sms:번호,번호?body= 형식 */
export function buildSmsHref(phones, text, userAgent = "") {
  const body = encodeURIComponent(String(text || ""));
  const numbers = (phones || []).join(",");
  const isIOS = /iPhone|iPad|iPod/i.test(userAgent);
  return isIOS ? `sms:/open?addresses=${numbers}&body=${body}` : `sms:${numbers}?body=${body}`;
}

/** 문자앱을 열 수 있는 기기(휴대폰·태블릿)인지 */
export function isPhoneLike(userAgent = "") {
  return /Android|iPhone|iPad|iPod|Mobile/i.test(userAgent);
}
