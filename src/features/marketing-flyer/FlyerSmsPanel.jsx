import { useEffect, useMemo, useRef, useState } from "react";

import {
  fetchCustomerOrderStats,
  fetchSalesRepsLite,
  fetchSmsCustomers,
  getStaffDetail,
  loginStaff,
  logFlyerSms,
  logoutStaff,
} from "@/lib/supabase";
import { ORDER_SITE_URL } from "./OrderPhotoGuide.jsx";
import {
  SMS_DEFAULT_GROUP_SIZE,
  SMS_GROUP_SIZES,
  SMS_MAX_BYTES,
  buildDefaultSmsText,
  buildRecipientRows,
  buildSmsHref,
  chunkRecipients,
  isPhoneLike,
  smsBytes,
  uniquePhones,
} from "./flyerSms.js";

/**
 * 전단지 문자 발송 (2026-12-30) — 홍보 전단 편집 패널 맨 아래 칸.
 *
 * 주문 안내 문구를 거래처에 문자로 보낸다. 서버 발송(솔라피)이 아니라 **휴대폰 문자앱을 여는 방식**:
 *   받을 거래처 체크 → [문자앱 열기] → 번호·본문이 채워진 문자 작성 화면 → 사람이 보내기.
 * 전단 템플릿·자동 저장·내보내기와는 상태를 공유하지 않는다 (본문만 전단 값에서 읽어 온다).
 * 로그인은 기존 전단(/)의 거래처 단가용 직원 로그인과 같은 세션을 쓴다.
 */

const TEXT_STORAGE_KEY = "promo-flyer-sms-text-v1";
const PANEL_ID = "flyer-sms";

const QUICK_FILTERS = [
  { key: "all", label: "전체", needsStats: false },
  { key: "never", label: "주문 없는 곳", needsStats: true },
  { key: "churn", label: "주문 끊긴 곳", needsStats: true },
  { key: "new", label: "신규 30일", needsStats: false },
];

function readSavedText() {
  try {
    return localStorage.getItem(TEXT_STORAGE_KEY) || "";
  } catch {
    return "";
  }
}

function writeSavedText(value) {
  try {
    if (value) localStorage.setItem(TEXT_STORAGE_KEY, value);
    else localStorage.removeItem(TEXT_STORAGE_KEY);
  } catch {
    // 저장 실패는 무시 — 이번 화면에서는 그대로 쓸 수 있다
  }
}

async function copyText(value) {
  try {
    await navigator.clipboard.writeText(value);
    return true;
  } catch {
    return false;
  }
}

function newBatchId() {
  try {
    return crypto.randomUUID();
  } catch {
    return "";
  }
}

export function FlyerSmsPanel({ template }) {
  const detailsRef = useRef(null);
  const [staff, setStaff] = useState(null);
  const [authChecked, setAuthChecked] = useState(false);
  const [loginId, setLoginId] = useState("");
  const [loginPw, setLoginPw] = useState("");
  const [loginBusy, setLoginBusy] = useState(false);
  const [loginError, setLoginError] = useState("");

  const [customers, setCustomers] = useState([]);
  const [stats, setStats] = useState(null);
  const [reps, setReps] = useState([]);
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState("");

  const [quick, setQuick] = useState("all");
  const [repFilter, setRepFilter] = useState("");
  const [search, setSearch] = useState("");
  const [selected, setSelected] = useState(() => new Set());

  const defaultText = useMemo(() => buildDefaultSmsText(template, ORDER_SITE_URL), [template]);
  const [customText, setCustomText] = useState("");
  const text = customText || defaultText;

  const [groupSize, setGroupSize] = useState(SMS_DEFAULT_GROUP_SIZE);
  const [opened, setOpened] = useState(() => new Set());
  const [batchId, setBatchId] = useState("");
  const [notice, setNotice] = useState("");

  const phoneLike = typeof navigator !== "undefined" && isPhoneLike(navigator.userAgent);
  const isManager = staff?.role === "owner" || staff?.role === "manager";

  // 저장해 둔 본문 · 로그인 세션 복원 · #flyer-sms 로 들어오면 이 칸을 펼친다
  useEffect(() => {
    setCustomText(readSavedText());
    let active = true;
    getStaffDetail()
      .then((detail) => active && setStaff(detail))
      .catch(() => active && setStaff(null))
      .finally(() => active && setAuthChecked(true));
    if (typeof window !== "undefined" && window.location.hash === `#${PANEL_ID}` && detailsRef.current) {
      detailsRef.current.open = true;
      detailsRef.current.scrollIntoView({ block: "start" });
    }
    return () => {
      active = false;
    };
  }, []);

  // 로그인되면 거래처·통계·담당자 목록을 읽는다
  useEffect(() => {
    if (!staff) {
      setCustomers([]);
      setStats(null);
      setReps([]);
      setSelected(new Set());
      return undefined;
    }
    let active = true;
    setLoading(true);
    setLoadError("");
    Promise.all([fetchSmsCustomers(), fetchCustomerOrderStats(), fetchSalesRepsLite()])
      .then(([customerRows, statMap, repRows]) => {
        if (!active) return;
        setCustomers(customerRows);
        setStats(statMap);
        setReps(repRows);
      })
      .catch((error) => {
        if (active) setLoadError(error instanceof Error ? error.message : "거래처 목록을 불러오지 못했습니다.");
      })
      .finally(() => active && setLoading(false));
    return () => {
      active = false;
    };
  }, [staff]);

  const rows = useMemo(() => buildRecipientRows(customers, stats), [customers, stats]);
  const repName = useMemo(() => new Map(reps.map((rep) => [rep.code, rep.name])), [reps]);
  const repCodes = useMemo(
    () => [...new Set(rows.map((row) => row.repCode).filter(Boolean))].sort(),
    [rows],
  );

  const visible = useMemo(() => {
    const query = search.trim().toLowerCase();
    return rows.filter((row) => {
      if (repFilter && row.repCode !== repFilter) return false;
      if (quick === "never" && row.segment !== "never") return false;
      if (quick === "churn" && row.segment !== "churn") return false;
      if (quick === "new" && !row.isNew) return false;
      if (query && !row.name.toLowerCase().includes(query) && !row.id.toLowerCase().includes(query)) return false;
      return true;
    });
  }, [rows, repFilter, quick, search]);

  const sendableVisible = useMemo(() => visible.filter((row) => !row.blocked), [visible]);
  const selectedRows = useMemo(() => rows.filter((row) => selected.has(row.id) && !row.blocked), [rows, selected]);
  const chunks = useMemo(() => chunkRecipients(selectedRows, groupSize), [selectedRows, groupSize]);
  const bytes = smsBytes(text);
  const tooLong = bytes > SMS_MAX_BYTES;

  // 받는 곳·묶음 크기·본문이 바뀌면 "열어 본 묶음" 표시를 처음으로 되돌린다
  useEffect(() => {
    setOpened(new Set());
    setBatchId(newBatchId());
  }, [selectedRows, groupSize, text]);

  const toggle = (id) =>
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });

  const selectVisible = (checked) =>
    setSelected((prev) => {
      const next = new Set(prev);
      for (const row of sendableVisible) {
        if (checked) next.add(row.id);
        else next.delete(row.id);
      }
      return next;
    });

  const submitLogin = async (event) => {
    event.preventDefault();
    if (loginBusy) return;
    setLoginBusy(true);
    setLoginError("");
    const result = await loginStaff(loginId, loginPw);
    if (result.ok) {
      setLoginPw("");
      setStaff(await getStaffDetail());
    } else {
      setLoginError(result.error);
    }
    setLoginBusy(false);
  };

  const logout = async () => {
    await logoutStaff();
    setStaff(null);
    setNotice("");
  };

  const changeText = (value) => {
    const next = value === defaultText ? "" : value;
    setCustomText(next);
    writeSavedText(next);
  };

  const openChunk = (chunk) => {
    if (tooLong || !text.trim()) return;
    const phones = uniquePhones(chunk.rows);
    setOpened((prev) => new Set(prev).add(chunk.idx));
    setNotice(
      phoneLike
        ? `${chunk.idx + 1}묶음 문자 작성 화면을 열었습니다. 문자앱에서 [보내기]를 눌러야 발송됩니다.`
        : "PC에서는 문자앱이 열리지 않을 수 있습니다. 휴대폰에서 이 화면을 열어 보내 주세요.",
    );
    // 열린 묶음은 수발주 관리자 활동 로그에 남긴다 (실제 전송 여부는 알 수 없음) — 실패해도 발송은 막지 않는다
    void logFlyerSms({ batchId, customerIds: chunk.rows.map((row) => row.id), text });
    window.location.href = buildSmsHref(phones, text, navigator.userAgent);
  };

  const copyBody = async () => {
    setNotice((await copyText(text)) ? "문자 본문을 복사했습니다." : "복사하지 못했습니다. 본문을 길게 눌러 직접 복사해 주세요.");
  };

  const copyNumbers = async () => {
    const phones = uniquePhones(selectedRows);
    setNotice(
      (await copyText(phones.join(", ")))
        ? `받는 번호 ${phones.length}개를 복사했습니다.`
        : "복사하지 못했습니다.",
    );
  };

  return (
    <details id={PANEL_ID} ref={detailsRef}>
      <summary>전단지 문자 발송{selectedRows.length > 0 ? ` · ${selectedRows.length}곳 선택` : ""}</summary>
      <div className="mkt-sms">
        <p className="mkt-editor-help">
          주문 안내 문구를 거래처에 문자로 보냅니다. 휴대폰에서 [문자앱 열기]를 누르면 받는 번호와 본문이 채워진 문자 작성 화면이 열립니다.
        </p>

        {!authChecked && <p className="mkt-sms__muted">로그인 상태를 확인하는 중입니다…</p>}

        {authChecked && !staff && (
          <form className="mkt-sms__login" onSubmit={submitLogin}>
            <strong>수발주 관리자 계정으로 로그인</strong>
            <label className="mkt-field">
              <span>아이디 (사번 · 로그인 ID · 이메일)</span>
              <input
                value={loginId}
                inputMode="email"
                autoCapitalize="none"
                autoComplete="username"
                spellCheck={false}
                onChange={(event) => setLoginId(event.target.value)}
              />
            </label>
            <label className="mkt-field">
              <span>비밀번호</span>
              <input
                type="password"
                value={loginPw}
                autoComplete="current-password"
                onChange={(event) => setLoginPw(event.target.value)}
              />
            </label>
            {loginError && <p className="mkt-sms__error" role="alert">{loginError}</p>}
            <button className="mkt-button mkt-button--secondary" type="submit" disabled={loginBusy}>
              {loginBusy ? "확인 중…" : "로그인"}
            </button>
            <p className="mkt-sms__muted">영업사원은 본인 담당 거래처만, 대표·매니저는 전체 거래처가 보입니다.</p>
          </form>
        )}

        {staff && (
          <>
            <div className="mkt-sms__session">
              <span>🔐 {staff.label} 로그인됨</span>
              <button type="button" onClick={logout}>로그아웃</button>
            </div>

            <div className="mkt-sms__block">
              <strong className="mkt-sms__label">받을 거래처</strong>
              <div className="mkt-sms__chips">
                {QUICK_FILTERS.filter((filter) => !filter.needsStats || stats).map((filter) => (
                  <button
                    key={filter.key}
                    type="button"
                    className={`mkt-sms__chip${quick === filter.key ? " mkt-sms__chip--on" : ""}`}
                    aria-pressed={quick === filter.key}
                    onClick={() => setQuick(filter.key)}
                  >
                    {filter.label}
                  </button>
                ))}
              </div>
              {!stats && !loading && (
                <p className="mkt-sms__muted">주문 이력을 불러오지 못해 주문 기준 필터는 숨겼습니다.</p>
              )}
              <div className="mkt-sms__filters">
                <input
                  className="mkt-sms__input"
                  value={search}
                  placeholder="상호명 · 코드 검색"
                  autoComplete="off"
                  spellCheck={false}
                  onChange={(event) => setSearch(event.target.value)}
                />
                {isManager && (
                  <select className="mkt-sms__input" value={repFilter} onChange={(event) => setRepFilter(event.target.value)}>
                    <option value="">담당 전체</option>
                    {repCodes.map((code) => (
                      <option key={code} value={code}>{code} {repName.get(code) || ""}</option>
                    ))}
                  </select>
                )}
              </div>

              {loading && <p className="mkt-sms__muted">거래처를 불러오는 중입니다…</p>}
              {loadError && <p className="mkt-sms__error" role="alert">{loadError}</p>}

              {!loading && !loadError && (
                <>
                  <div className="mkt-sms__bulk">
                    <button type="button" onClick={() => selectVisible(true)} disabled={sendableVisible.length === 0}>
                      보이는 {sendableVisible.length}곳 전체 선택
                    </button>
                    <button type="button" onClick={() => selectVisible(false)} disabled={sendableVisible.length === 0}>
                      선택 해제
                    </button>
                  </div>
                  <ul className="mkt-sms__list">
                    {visible.length === 0 && <li className="mkt-sms__empty">조건에 맞는 거래처가 없습니다.</li>}
                    {visible.map((row) => (
                      <li key={row.id} className={row.blocked ? "mkt-sms__row mkt-sms__row--off" : "mkt-sms__row"}>
                        <label>
                          <input
                            type="checkbox"
                            checked={!row.blocked && selected.has(row.id)}
                            disabled={Boolean(row.blocked)}
                            onChange={() => toggle(row.id)}
                          />
                          <span className="mkt-sms__name">{row.name}</span>
                          {row.blocked ? (
                            <span className="mkt-sms__tag">{row.blocked}</span>
                          ) : (
                            <span className="mkt-sms__meta">
                              {stats
                                ? row.orderCount > 0
                                  ? row.lastGap !== null && row.lastGap <= 0 ? "오늘 주문" : `마지막 ${row.lastGap}일 전`
                                  : "주문 없음"
                                : ""}
                            </span>
                          )}
                        </label>
                      </li>
                    ))}
                  </ul>
                  <div className="mkt-sms__count">
                    <span>보낼 수 있는 곳 {sendableVisible.length} / {visible.length}</span>
                    <b>{selectedRows.length}곳 선택</b>
                  </div>
                </>
              )}
            </div>

            <div className="mkt-sms__block">
              <label className="mkt-field">
                <span>문자 본문 (전단에 적은 마감 시간 · 주문 주소 · 문의 전화로 자동 작성)</span>
                <textarea
                  className="mkt-sms__text"
                  rows={12}
                  value={text}
                  onChange={(event) => changeText(event.target.value)}
                />
              </label>
              <div className="mkt-sms__count">
                {customText ? (
                  <button type="button" className="mkt-sms__link" onClick={() => changeText("")}>
                    전단 값으로 다시 작성
                  </button>
                ) : (
                  <span>전단 값을 바꾸면 본문도 따라 바뀝니다</span>
                )}
                <b className={tooLong ? "mkt-sms__over" : ""}>{bytes} / {SMS_MAX_BYTES} byte</b>
              </div>
              {tooLong && <p className="mkt-sms__error" role="alert">본문이 너무 깁니다. {SMS_MAX_BYTES}byte 이하로 줄여 주세요.</p>}
            </div>

            <div className="mkt-sms__block">
              <label className="mkt-field">
                <span>한 번에 여는 묶음 크기 (문자앱 단체 수신자 한도에 맞추세요)</span>
                <select className="mkt-sms__input" value={groupSize} onChange={(event) => setGroupSize(Number(event.target.value))}>
                  {SMS_GROUP_SIZES.map((size) => (
                    <option key={size} value={size}>{size === 0 ? "전체를 한 번에" : `${size}곳씩`}</option>
                  ))}
                </select>
              </label>

              {!phoneLike && (
                <p className="mkt-sms__warn">
                  지금은 PC 화면입니다. 문자앱은 휴대폰에서만 열리니, 휴대폰으로 이 주소(전단지 사이트 /promo)를 열어 보내 주세요. 아래 [본문 복사]·[번호 복사]는 PC에서도 쓸 수 있습니다.
                </p>
              )}

              {chunks.length === 0 ? (
                <p className="mkt-sms__muted">받을 거래처를 체크하면 여기에 [문자앱 열기] 버튼이 생깁니다.</p>
              ) : (
                <div className="mkt-sms__chunks">
                  {chunks.map((chunk) => (
                    <button
                      key={chunk.idx}
                      type="button"
                      className={`mkt-button ${opened.has(chunk.idx) ? "mkt-button--ghost" : "mkt-button--secondary"}`}
                      disabled={tooLong || !text.trim()}
                      onClick={() => openChunk(chunk)}
                    >
                      {opened.has(chunk.idx) ? "✓ " : ""}
                      {chunks.length > 1 ? `${chunk.idx + 1}묶음 ` : ""}문자앱 열기 ({chunk.rows.length}곳)
                    </button>
                  ))}
                </div>
              )}

              <div className="mkt-sms__bulk">
                <button type="button" onClick={copyBody} disabled={!text.trim()}>본문 복사</button>
                <button type="button" onClick={copyNumbers} disabled={selectedRows.length === 0}>번호 복사</button>
              </div>
              {notice && <p className="mkt-sms__notice" role="status">{notice}</p>}
              <p className="mkt-sms__muted">
                전단 이미지를 함께 보내려면 위 [PNG 2장]으로 저장한 뒤 문자앱에서 사진으로 첨부하세요. 문자앱을 연 기록은 수발주 관리자 활동 로그에 남습니다.
              </p>
            </div>
          </>
        )}
      </div>
    </details>
  );
}
