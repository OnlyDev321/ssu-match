/**
 * Module hỗ trợ tương tác với cổng trường u-SAINT thông qua usaint-lib.
 * Được sử dụng trong Next.js API Route (BFF).
 *
 * Chức năng:
 * 1. authenticateUsaint: Xác thực tài khoản với cổng trường u-SAINT SSO (MYSAPSSO2).
 * 2. fetchStudentProfileFromSap: Lấy thông tin sinh viên từ ứng dụng SAP WDA (ZCMW1001n).
 * 3. fetchTimetableFromSap: Lấy thời khóa biểu cá nhân từ ứng dụng SAP WDA (ZCMW2102).
 */

import { SapSsoClient, SapWdaClient, SapEventQueue } from "usaint-lib";
import type { SapComboBox, SapTable } from "usaint-lib";
import { extractTimetableCells, parseTimetableCells } from "@/lib/timetableParser";
import type {
  UsaintLoginResult,
  StudentProfile,
  TimetableDomNode,
  TimetableFetchResult,
  TimetableTerm,
} from "@/lib/types";

export type { UsaintLoginResult };

/**
 * Bảng mã định danh điều khiển (Control IDs) trong ứng dụng SAP ZCMW1001 (Thông tin sinh viên).
 * Nguồn: Cổng trường Soongsil u-SAINT WDA.
 */
export const SAP_STUDENT_INFO_CONTROL_IDS = {
  STUDENT_ID: "ZCMW1001.ID_0001:VIW_DEFAULT.STUDENT12", // Mã số sinh viên (VD: "20211234")
  LAST_NAME: "ZCMW1001.ID_0001:VIW_DEFAULT.NACHN", // Họ tiếng Hàn
  FIRST_NAME: "ZCMW1001.ID_0001:VIW_DEFAULT.VORNA", // Tên tiếng Hàn
  ENGLISH_NAME: "ZCMW1001.ID_0001:VIW_DEFAULT.RUFNM", // Tên tiếng Anh
  HANJA_NAME: "ZCMW1001.ID_0001:VIW_DEFAULT.BIRTHNAME", // Tên chữ Hán (Hanja)
  STATUS: "ZCMW1001.ID_0001:VIW_DEFAULT.STAT", // Trạng thái học vụ (재학, 휴학...)
  FACULTY: "ZCMW1001.ID_0001:VIW_DEFAULT.COLEG_TXT", // Viện / Trường chủ quản (단과대학, VD: "IT대학")
  DEPARTMENT: "ZCMW1001.ID_0001:VIW_DEFAULT.DEPT_TXT", // Khoa / Ngành (학부/학과, VD: "소프트웨어학부")
  CLASS: "ZCMW1001.ID_0001:VIW_DEFAULT.TITEL", // Lớp / Chức danh sinh viên
  YEAR: "ZCMW1001.ID_0001:VIW_DEFAULT.CMSTYEAR", // Năm học hiện tại (1, 2, 3, 4)
  SEMESTER: "ZCMW1001.ID_0001:VIW_DEFAULT.ZSCHTERM", // Học kỳ (1학기, 2학기)
  EMAIL: "ZCMW1001.ID_0001:VIW_DEFAULT.SMTP_ADDR", // Email trường @soongsil.ac.kr
  AVATAR: "ZCMW1001.ID_0001:VIW_DEFAULT.ST_IMAGE", // Ảnh thẻ sinh viên
  ADMISSION_DATE: "ZCMW1001.ID_0001:VIW_DEFAULT.TC_DEFAULT_APPLY_DT", // Ngày nhập học
} as const;

/**
 * Trích xuất giá trị văn bản từ một SAP Control theo ID.
 */
function getControlValue(wda: SapWdaClient, id: string): string {
  try {
    const control = wda.getControlById(id);
    if (!control) return "";
    const value = "value" in control ? control.value : "";
    const text = "text" in control ? control.text : "";
    const val = value || text || "";
    return String(val).trim();
  } catch {
    return "";
  }
}

/**
 * Xác thực thông tin sinh viên với cổng trường Soongsil u-SAINT SSO.
 *
 * @param studentId Mã số sinh viên (VD: "20211234")
 * @param password Mật khẩu u-SAINT
 * @returns Object chứa trạng thái đăng nhập và chuỗi session cookies chứa MYSAPSSO2
 */
export async function authenticateUsaint(
  studentId: string,
  password: string,
): Promise<UsaintLoginResult> {
  if (!studentId || !password) {
    return {
      success: false,
      errorCode: "MISSING_FIELDS",
      error: "Mã số sinh viên và mật khẩu là bắt buộc.",
    };
  }

  try {
    const ssoClient = new SapSsoClient();
    const sessionString = await ssoClient.login(studentId, password);

    // Kiểm tra tính hợp lệ của cookie MYSAPSSO2
    if (!sessionString || !sessionString.includes("MYSAPSSO2")) {
      return {
        success: false,
        errorCode: "INVALID_CREDENTIALS",
        error: "Sai mã số sinh viên hoặc mật khẩu u-SAINT.",
      };
    }

    return {
      success: true,
      sessionCookies: sessionString,
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : "Network error";
    return {
      success: false,
      errorCode: "USAINT_UNAVAILABLE",
      error: message || "Lỗi kết nối tới máy chủ SSO Soongsil u-SAINT.",
    };
  }
}

/**
 * Bước 4: Lấy hồ sơ thông tin sinh viên từ ứng dụng SAP WDA (ZCMW1001n).
 *
 * @param sessionCookies Chuỗi Cookie chứa MYSAPSSO2 nhận được sau khi đăng nhập thành công
 * @param fallbackStudentId Mã số sinh viên dự phòng nếu SAP không trả về ID
 * @returns Thông tin sinh viên StudentProfile đã được trích xuất và chuẩn hóa
 */
export async function fetchStudentProfileFromSap(
  sessionCookies: string,
  fallbackStudentId?: string,
): Promise<StudentProfile | null> {
  if (!sessionCookies) return null;

  try {
    // 1. Khởi tạo SapWdaClient kết nối tới máy chủ ECC của Soongsil u-SAINT
    const wda = new SapWdaClient(
      "https://ecc.ssu.ac.kr:8443",
      "ZCMW1001n", // Mã ứng dụng thông tin sinh viên
      sessionCookies,
    );

    // 2. Bắt tay (handshake) và khởi tạo session WDA
    const initResult = await wda.initialize();
    if (!initResult.isSuccess) {
      console.warn("Không thể khởi tạo phiên SAP WDA ZCMW1001n:", initResult);
      return null;
    }

    // 3. Trích xuất các trường dữ liệu theo bảng CONTROL_IDS
    const studentId =
      getControlValue(wda, SAP_STUDENT_INFO_CONTROL_IDS.STUDENT_ID) ||
      fallbackStudentId ||
      "";
    const lastName = getControlValue(
      wda,
      SAP_STUDENT_INFO_CONTROL_IDS.LAST_NAME,
    );
    const firstName = getControlValue(
      wda,
      SAP_STUDENT_INFO_CONTROL_IDS.FIRST_NAME,
    );
    const englishName = getControlValue(
      wda,
      SAP_STUDENT_INFO_CONTROL_IDS.ENGLISH_NAME,
    );
    const fullName =
      `${lastName}${firstName}`.trim() ||
      englishName ||
      `숭실학우 (${studentId.slice(-4)})`;

    const department =
      getControlValue(wda, SAP_STUDENT_INFO_CONTROL_IDS.DEPARTMENT) ||
      "소프트웨어학부";
    const faculty =
      getControlValue(wda, SAP_STUDENT_INFO_CONTROL_IDS.FACULTY) || "IT대학";
    const academicYear =
      getControlValue(wda, SAP_STUDENT_INFO_CONTROL_IDS.YEAR) || "1";
    const semester = getControlValue(
      wda,
      SAP_STUDENT_INFO_CONTROL_IDS.SEMESTER,
    );
    const status = getControlValue(wda, SAP_STUDENT_INFO_CONTROL_IDS.STATUS);
    const rawEmail = getControlValue(wda, SAP_STUDENT_INFO_CONTROL_IDS.EMAIL);
    // Luôn chuẩn hóa email theo đúng mã số sinh viên Soongsil: <studentId>@soongsil.ac.kr
    const email = studentId ? `${studentId}@soongsil.ac.kr` : (rawEmail || "");

    // 4. Trích xuất số điện thoại (휴대전화)
    let phoneNumber: string | undefined;

    const phoneRegex = /(01[016789][-\s]?\d{3,4}[-\s]?\d{4})/;
    const formatPhone = (raw: string): string => {
      const match = raw.match(phoneRegex);
      if (!match) return raw.trim();
      const digits = match[1].replace(/[^\d]/g, "");
      if (digits.length === 11) {
        return `${digits.slice(0, 3)}-${digits.slice(3, 7)}-${digits.slice(7)}`;
      } else if (digits.length === 10) {
        return `${digits.slice(0, 3)}-${digits.slice(3, 6)}-${digits.slice(6)}`;
      }
      return match[1];
    };

    // Bước 4.1: Kiểm tra các Control ID thông dụng trong view mặc định
    const candidatePhoneControlIds = [
      "ZCMW1001.ID_0001:VIW_DEFAULT.HP_NO",
      "ZCMW1001.ID_0001:VIW_DEFAULT.TELNO",
      "ZCMW1001.ID_0001:VIW_DEFAULT.MOB_NUMBER",
      "ZCMW1001.ID_0001:VIW_DEFAULT.TC_DEFAULT_HP_NO",
      "ZCMW1001.ID_0001:VIW_DEFAULT.TC_DEFAULT_TELNO",
      "ZCMW1001.ID_0001:VIW_DEFAULT.TC_DEFAULT_HP",
    ];

    for (const cid of candidatePhoneControlIds) {
      const val = getControlValue(wda, cid);
      if (val && phoneRegex.test(val)) {
        phoneNumber = formatPhone(val);
        break;
      }
    }

    // Bước 4.2: Quét toàn bộ phần tử trong DOM view hiện tại
    if (!phoneNumber) {
      wda.$("input, span, td, div, p").each((_, el) => {
        if (phoneNumber) return;
        const rawVal = wda.$(el).val();
        const text = String(Array.isArray(rawVal) ? rawVal.join(" ") : (rawVal || wda.$(el).text() || "")).trim();
        if (phoneRegex.test(text)) {
          phoneNumber = formatPhone(text);
        }
      });
    }

    // Bước 4.3: Nếu chưa tìm thấy, kích hoạt chuyển sang tab "신상정보" (Personal Info / Liên lạc)
    if (!phoneNumber) {
      try {
        let targetTabId = "";
        let targetTsId = "";

        wda.$('[ct="TAB"], [role="tab"], .urSTTItem').each((_, el) => {
          if (targetTabId) return;
          const text = wda.$(el).text() || "";
          if (text.includes("신상") || text.includes("연락")) {
            targetTabId = wda.$(el).attr("id") || "";
            const tsParent = wda.$(el).closest('[ct="TS"]');
            if (tsParent.length > 0) {
              targetTsId = tsParent.attr("id") || "";
            }
          }
        });

        if (!targetTabId) {
          wda.$("[id]").each((_, el) => {
            if (targetTabId) return;
            const text = wda.$(el).text() || "";
            const id = wda.$(el).attr("id") || "";
            if ((text.includes("신상정보") || text.includes("신상")) && id.includes("TAB")) {
              targetTabId = id;
            }
          });
        }

        if (targetTabId) {
          const queue = new SapEventQueue();
          queue.addEvent(
            "ClientInspector_Notify",
            { Id: "WD01", Data: "CssMatchesHtmlVersion:TRUE" },
            { ResponseData: "delta", EnqueueCardinality: "single" },
          );
          queue.addEvent(
            "TabStrip_TabSelect",
            {
              Id: targetTsId || targetTabId,
              Item: targetTabId,
            },
            { ResponseData: "delta", ClientAction: "submit" },
          );
          queue.addFormRequest(`@{"sFocussedId":"${targetTabId}"}`);

          await wda.dispatchEvents(queue);

          wda.$("input, span, td, div, p").each((_, el) => {
            if (phoneNumber) return;
            const rawVal = wda.$(el).val();
            const text = String(Array.isArray(rawVal) ? rawVal.join(" ") : (rawVal || wda.$(el).text() || "")).trim();
            if (phoneRegex.test(text)) {
              phoneNumber = formatPhone(text);
            }
          });
        }
      } catch (tabError) {
        console.warn("Không thể chuyển tab 신상정보 trong SAP WDA:", tabError);
      }
    }

    // 4. Trích xuất ảnh thẻ sinh viên (Avatar) nếu có
    let avatarUrl: string | undefined;
    try {
      const avatarSelector = `img[id="${SAP_STUDENT_INFO_CONTROL_IDS.AVATAR}"]`;
      const avatarEl = wda.$(avatarSelector);
      if (avatarEl.length > 0) {
        const lsDataStr = avatarEl.attr("lsdata") || "";
        // lsdata thường có dạng: {1:'100px', 2:'110px', 3:'http\x3a\x2f\x2f...', 19:'TOP'}
        const urlMatch = lsDataStr.match(/3:'([^']+)'/);
        if (urlMatch && urlMatch[1]) {
          const rawUrl = urlMatch[1].replace(/\\x([0-9a-fA-F]{2})/g, (_, hex) =>
            String.fromCharCode(parseInt(hex, 16)),
          );

          // Tải ảnh trực tiếp từ server để chuyển thành Base64 Data URL (tránh lỗi CORS)
          const imgRes = await fetch(rawUrl, {
            headers: {
              Cookie: sessionCookies,
            },
          });

          if (imgRes.ok) {
            const arrayBuffer = await imgRes.arrayBuffer();
            const contentType =
              imgRes.headers.get("content-type") || "image/jpeg";
            const base64 = Buffer.from(arrayBuffer).toString("base64");
            avatarUrl = `data:${contentType};base64,${base64}`;
          } else {
            avatarUrl = rawUrl;
          }
        }
      }
    } catch (avatarError) {
      console.warn("Không thể tải ảnh thẻ sinh viên từ u-SAINT:", avatarError);
    }

    const profile: StudentProfile = {
      studentId,
      name: fullName,
      department,
      faculty,
      academicYear,
      email,
      phone: phoneNumber,
      status: status || undefined,
      semester: semester || undefined,
      avatarUrl,
    };

    return profile;
  } catch (error) {
    console.error("Lỗi khi trích xuất thông tin sinh viên từ SAP WDA:", error);
    return null;
  }
}

const TIMETABLE_APP = "ZCMW2102"; // 개인수업시간표조회 (학생용)
const TIMETABLE_TIMEOUT_MS = 120_000;

/**
 * Đọc năm học / học kỳ đang chọn trên màn hình thời khóa biểu (VD: "2026"/"2026학년도", "092"/"2학기").
 */
function readTimetableTerm(wda: SapWdaClient): TimetableTerm | null {
  const combos: { key: string; text: string }[] = [];
  wda.$('[ct="CO"], [ct="CB"]').each((_, el) => {
    const id = wda.$(el).attr("id");
    const combo = id ? wda.getControlById<SapComboBox>(id) : null;
    if (combo) combos.push({ key: combo.selectedKey.trim(), text: combo.selectedText.trim() });
  });
  const year = combos.find((c) => /^\d{4}$/.test(c.key) && c.text);
  const semester = combos.find((c) => c.text.includes("학기") && c.key);
  if (!year || !semester) return null;
  return { yearKey: year.key, yearLabel: year.text, semesterKey: semester.key, semesterLabel: semester.text };
}

async function loadTimetable(sessionCookies: string, requestedTerm?: TimetableTerm): Promise<TimetableFetchResult> {
  const wda = new SapWdaClient("https://ecc.ssu.ac.kr:8443", TIMETABLE_APP, sessionCookies);
  const initResult = await wda.initialize();
  if (!initResult.isSuccess) return { ok: false, reason: "timetable screen initialization failed" };

  const term = readTimetableTerm(wda);
  const selectors = getTimetableSelectors(wda);
  if (!term || !selectors) return { ok: false, reason: "year/semester selectors not found" };
  const availableTerms = buildAvailableTerms(selectors.years, selectors.semesters);

  if (requestedTerm) {
    const yearCombo = wda.getControlById<SapComboBox>(selectors.yearId);
    if (!yearCombo || !selectors.years.some((option) => option.key === requestedTerm.yearKey)) {
      return { ok: false, reason: "requested academic year is unavailable" };
    }
    if (yearCombo.selectedKey !== requestedTerm.yearKey) {
      const result = await yearCombo.selectByKey(requestedTerm.yearKey);
      if (!result.isSuccess) return { ok: false, reason: "year selection failed" };
    }
    const semesterCombo = wda.getControlById<SapComboBox>(selectors.semesterId);
    if (!semesterCombo || !selectors.semesters.some((option) => option.key === requestedTerm.semesterKey)) {
      return { ok: false, reason: "requested semester is unavailable" };
    }
    if (semesterCombo.selectedKey !== requestedTerm.semesterKey) {
      const result = await semesterCombo.selectByKey(requestedTerm.semesterKey);
      if (!result.isSuccess) return { ok: false, reason: "semester selection failed" };
    }
  }

  const readCurrentTerm = (fallbackTerm: TimetableTerm) => {
    // Kỳ mới đôi khi chỉ hiện thông báo "수강신청 자료가 없습니다" và không tạo control bảng.
    // Vẫn kiểm tra thông báo trước khi trả lỗi để luồng đăng nhập có thể dò kỳ trước.
    let table: SapTable | null = null;
    let headers: string[] = [];
    wda.$('[ct="ST"]').each((_, el) => {
      const id = wda.$(el).attr("id");
      const candidate = !table && id ? wda.getControlById<SapTable>(id) : null;
      const candidateHeaders = candidate ? candidate.getHeaders() : [];
      if (candidate && candidateHeaders.includes("시간") && candidateHeaders.includes("월")) {
        table = candidate;
        headers = candidateHeaders;
      }
    });
    const found = table as SapTable | null;
    if (!found) {
      const pageText = wda.$("body").text().replace(/\s+/g, " ");
      if (/수강신청\s*자료가\s*없습니다/.test(pageText)) {
        return { ok: false as const, reason: "no timetable data for selected term" };
      }
      return { ok: false as const, reason: "timetable table not found" };
    }

    const activeTerm = readTimetableTerm(wda) ?? fallbackTerm;
    const activeNode = wda.$(`[id="${found.id}"]`).get(0) as unknown as TimetableDomNode | undefined;
    if (!activeNode) return { ok: false as const, reason: "timetable table element missing" };
    return parseTimetableCells(extractTimetableCells(activeNode, headers), headers, {
      term: activeTerm,
      expectedRows: found.getTotalRowCount(),
      fetchedAt: new Date().toISOString(),
    });
  };
  const initial = readCurrentTerm(term);
  if (!initial.ok && (requestedTerm || !["no timetable data for selected term", "timetable table not found"].includes(initial.reason))) return initial;
  if (!initial.ok) {
    // Không có bảng cho kỳ hiện tại: dò ngược cho đến kỳ đầu tiên có lịch hợp lệ.
    const candidates = buildPreviousTerms(selectors.years, selectors.semesters, term);
    for (const candidate of candidates) {
      const yearCombo = wda.getControlById<SapComboBox>(selectors.yearId);
      const semesterCombo = wda.getControlById<SapComboBox>(selectors.semesterId);
      if (!yearCombo || !semesterCombo) return { ok: false, reason: "year/semester selectors unavailable" };
      if (yearCombo.selectedKey !== candidate.yearKey) {
        const yearChange = await yearCombo.selectByKey(candidate.yearKey);
        if (!yearChange.isSuccess) return { ok: false, reason: "year selection failed" };
      }
      const refreshedSemester = wda.getControlById<SapComboBox>(selectors.semesterId);
      if (!refreshedSemester) return { ok: false, reason: "semester selector unavailable" };
      if (refreshedSemester.selectedKey !== candidate.semesterKey) {
        const semesterChange = await refreshedSemester.selectByKey(candidate.semesterKey);
        if (!semesterChange.isSuccess) return { ok: false, reason: "semester selection failed" };
      }
      const result = readCurrentTerm(candidate);
      if (
        !result.ok &&
        result.reason !== "no timetable data for selected term" &&
        result.reason !== "timetable table not found"
      ) {
        return result;
      }
      if (result.ok && result.timetable.courses.length > 0) {
        return { ...result, timetables: [result.timetable], availableTerms };
      }
    }
    return initial;
  }
  if (requestedTerm || initial.timetable.courses.length > 0) {
    return { ...initial, timetables: [initial.timetable], availableTerms };
  }

  // Chỉ dò ngược đến kỳ gần nhất có lịch để trang cá nhân có thể hiển thị nhanh.
  const candidates = buildPreviousTerms(selectors.years, selectors.semesters, term);
  for (const candidate of candidates) {
    const yearCombo = wda.getControlById<SapComboBox>(selectors.yearId);
    const semesterCombo = wda.getControlById<SapComboBox>(selectors.semesterId);
    if (!yearCombo || !semesterCombo) return { ok: false, reason: "year/semester selectors unavailable" };
    if (yearCombo.selectedKey !== candidate.yearKey) {
      const yearChange = await yearCombo.selectByKey(candidate.yearKey);
      if (!yearChange.isSuccess) return { ok: false, reason: "year selection failed" };
    }
    const refreshedSemester = wda.getControlById<SapComboBox>(selectors.semesterId);
    if (!refreshedSemester) return { ok: false, reason: "semester selector unavailable" };
    if (refreshedSemester.selectedKey !== candidate.semesterKey) {
      const semesterChange = await refreshedSemester.selectByKey(candidate.semesterKey);
      if (!semesterChange.isSuccess) return { ok: false, reason: "semester selection failed" };
    }
    const result = readCurrentTerm(candidate);
    if (!result.ok) {
      if (result.reason === "no timetable data for selected term" || result.reason === "timetable table not found") continue;
      return result;
    }
    if (result.timetable.courses.length > 0) {
      return { ...result, timetables: [result.timetable], availableTerms };
    }
  }
  return { ...initial, timetables: [initial.timetable], availableTerms };
}

function getTimetableSelectors(wda: SapWdaClient) {
  const combos: { id: string; combo: SapComboBox }[] = [];
  wda.$('[ct="CO"], [ct="CB"]').each((_, el) => {
    const id = wda.$(el).attr("id");
    const combo = id ? wda.getControlById<SapComboBox>(id) : null;
    if (id && combo) combos.push({ id, combo });
  });
  const year = combos.find(({ combo }) => /^\d{4}$/.test(combo.selectedKey) && combo.selectedText);
  const semester = combos.find(({ combo }) => combo.selectedText.includes("학기") && combo.selectedKey);
  if (!year || !semester) return null;
  return {
    yearId: year.id,
    semesterId: semester.id,
    years: year.combo.getAvailableOptions(),
    semesters: semester.combo.getAvailableOptions(),
  };
}

function buildPreviousTerms(
  years: { key: string; text: string }[],
  semesters: { key: string; text: string }[],
  current: TimetableTerm,
): TimetableTerm[] {
  const terms = years.flatMap((year) =>
    semesters.map((semester) => ({
      yearKey: year.key,
      yearLabel: year.text,
      semesterKey: semester.key,
      semesterLabel: semester.text,
    })),
  );
  terms.sort(
    (a, b) =>
      Number(b.yearKey) - Number(a.yearKey) ||
      semesters.findIndex((semester) => semester.key === b.semesterKey) -
        semesters.findIndex((semester) => semester.key === a.semesterKey),
  );
  const currentIndex = terms.findIndex((item) => item.yearKey === current.yearKey && item.semesterKey === current.semesterKey);
  return currentIndex < 0 ? [] : terms.slice(currentIndex + 1);
}

function buildAvailableTerms(
  years: { key: string; text: string }[],
  semesters: { key: string; text: string }[],
): TimetableTerm[] {
  return years.flatMap((year) => semesters.map((semester) => ({
    yearKey: year.key,
    yearLabel: year.text,
    semesterKey: semester.key,
    semesterLabel: semester.text,
  })));
}

/**
 * Lấy thời khóa biểu cá nhân từ ứng dụng SAP WDA (ZCMW2102) bằng phiên đăng nhập hiện tại.
 * Dùng SapWdaClient riêng (cookie jar và sap-contextid riêng) nên chạy song song được với màn hình hồ sơ.
 * Không bao giờ ném lỗi: mọi thất bại (khởi tạo, cấu trúc thay đổi, hết thời gian) trả về { ok: false, reason }.
 *
 * @param sessionCookies Chuỗi Cookie chứa MYSAPSSO2 nhận được sau khi đăng nhập thành công
 */
export async function fetchTimetableFromSap(sessionCookies: string): Promise<TimetableFetchResult> {
  if (!sessionCookies) return { ok: false, reason: "no u-SAINT session" };

  // Bắt lỗi ngay trên promise tải để lỗi xảy ra sau khi đã hết thời gian không thành unhandled rejection.
  const work = loadTimetable(sessionCookies).catch(
    (error: unknown): TimetableFetchResult => ({
      ok: false,
      reason: error instanceof Error ? error.message : "unknown error",
    }),
  );
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<TimetableFetchResult>((resolve) => {
    timer = setTimeout(() => resolve({ ok: false, reason: "timed out" }), TIMETABLE_TIMEOUT_MS);
  });
  try {
    return await Promise.race([work, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

/** Tải đúng một kỳ từ SAP trong phiên đăng nhập ngắn hạn phía máy chủ. */
export async function fetchTimetableTermFromSap(
  sessionCookies: string,
  term: TimetableTerm,
): Promise<TimetableFetchResult> {
  if (!sessionCookies) return { ok: false, reason: "no u-SAINT session" };
  const work = loadTimetable(sessionCookies, term).catch(
    (error: unknown): TimetableFetchResult => ({
      ok: false,
      reason: error instanceof Error ? error.message : "unknown error",
    }),
  );
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<TimetableFetchResult>((resolve) => {
    timer = setTimeout(() => resolve({ ok: false, reason: "timed out" }), 15_000);
  });
  try {
    return await Promise.race([work, timeout]);
  } finally {
    clearTimeout(timer);
  }
}
