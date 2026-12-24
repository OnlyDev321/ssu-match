import { NextRequest, NextResponse } from "next/server";
import { authenticateUsaint, fetchStudentProfileFromSap, fetchTimetableFromSap } from "@/lib/usaint";
import type { SupportedLanguage, StudentProfile, StudentTimetable, TimetableTerm } from "@/lib/types";

export const maxDuration = 150;

const MESSAGES = {
  MISSING_FIELDS: {
    ko: "학번과 비밀번호를 모두 입력해주세요.",
    en: "Please enter both student ID and password.",
    vi: "Mã số sinh viên và mật khẩu u-SAINT là bắt buộc.",
  },
  INVALID_CREDENTIALS: {
    ko: "학번 또는 u-SAINT 비밀번호가 올바르지 않습니다.",
    en: "Invalid student ID or u-SAINT password.",
    vi: "Sai mã số sinh viên hoặc mật khẩu u-SAINT.",
  },
  USAINT_UNAVAILABLE: {
    ko: "u-SAINT 포털 서버와 통신 중 오류가 발생했습니다.",
    en: "Failed to connect to the u-SAINT portal server.",
    vi: "Không thể kết nối tới cổng u-SAINT.",
  },
  BACKEND_UNAVAILABLE: {
    ko: "u-SAINT 인증은 완료되었으나 SSUMatch 서버에 일시적으로 연결할 수 없습니다.",
    en: "u-SAINT verification succeeded, but the SSUMatch server is temporarily unavailable.",
    vi: "Đã xác thực u-SAINT nhưng máy chủ SSUMatch tạm thời không khả dụng.",
  },
  SERVER_ERROR: {
    ko: "예기치 않은 서버 오류가 발생했습니다. 다시 시도해주세요.",
    en: "An unexpected server error occurred. Please try again.",
    vi: "Đã xảy ra lỗi máy chủ ngoài dự kiến. Vui lòng thử lại.",
  },
  SUCCESS: {
    ko: "u-SAINT 포털 인증에 성공했습니다.",
    en: "u-SAINT login successful.",
    vi: "Đăng nhập u-SAINT thành công.",
  },
};

function getLanguage(
  req: NextRequest,
  bodyLanguage?: string,
): SupportedLanguage {
  if (bodyLanguage === "vi" || bodyLanguage === "en" || bodyLanguage === "ko") {
    return bodyLanguage;
  }
  const headerLang = req.headers.get("accept-language")?.toLowerCase() || "";
  if (headerLang.startsWith("vi")) return "vi";
  if (headerLang.startsWith("en")) return "en";
  return "ko";
}

/**
 * API ROUTE: /api/auth/usaint (Phương thức POST)
 * Cổng xác thực BFF (Backend-For-Frontend) đăng nhập với hệ thống u-SAINT SSO.
 */
export async function POST(req: NextRequest) {
  let lang: SupportedLanguage = "ko";
  const previousTimetableSessionId = req.cookies.get("usaint_timetable_session")?.value;
  try {
    // 1. Tiếp nhận Request & bóc tách studentId và password
    const body = await req.json();
    const { studentId, password, language } = body || {};
    lang = getLanguage(req, language);

    // 2. Kiểm tra đầu vào (Validation)
    if (!studentId || !password) {
      return NextResponse.json(
        {
          success: false,
          errorCode: "MISSING_FIELDS",
          error: MESSAGES.MISSING_FIELDS[lang],
        },
        { status: 400 },
      );
    }

    // 3. Gọi hàm xác thực qua usaint-lib
    const authResult = await authenticateUsaint(
      String(studentId).trim(),
      String(password),
    );

    // 4. Kiểm tra kết quả (Nếu không có vé MYSAPSSO2 hoặc sai thông tin)
    if (!authResult.success) {
      const code =
        (authResult.errorCode as keyof typeof MESSAGES) ||
        "INVALID_CREDENTIALS";
      const message = MESSAGES[code]
        ? MESSAGES[code][lang]
        : MESSAGES.INVALID_CREDENTIALS[lang];
      const status =
        code === "USAINT_UNAVAILABLE" || code === "SERVER_ERROR" ? 502 : 401;

      return NextResponse.json(
        {
          success: false,
          errorCode: code,
          error: message,
        },
        { status },
      );
    }

    // 5. Xác thực thành công: Lấy hồ sơ (ZCMW1001n) và thời khóa biểu (ZCMW2102) song song.
    //    Mỗi màn hình dùng SapWdaClient riêng; lỗi thời khóa biểu không làm hỏng đăng nhập hay hồ sơ.
    //    Cookie phiên u-SAINT chỉ được chuyển vào backend sau khi đăng nhập hoàn tất.
    let profile: StudentProfile | null = null;
    let timetable: StudentTimetable | null = null;
    let timetables: StudentTimetable[] = [];
    let timetableTerms: TimetableTerm[] = [];
    if (authResult.sessionCookies) {
      const [profileResult, timetableResult] = await Promise.allSettled([
        fetchStudentProfileFromSap(authResult.sessionCookies, String(studentId).trim()),
        fetchTimetableFromSap(authResult.sessionCookies),
      ]);
      profile = profileResult.status === "fulfilled" ? profileResult.value : null;
      if (timetableResult.status === "fulfilled" && timetableResult.value.ok) {
        timetable = timetableResult.value.timetable;
        timetables = timetableResult.value.timetables ?? [timetable];
        timetableTerms = timetableResult.value.availableTerms ?? [timetable.term];
      } else {
        const reason =
          timetableResult.status === "rejected"
            ? String(timetableResult.reason)
            : timetableResult.value.ok
              ? ""
              : timetableResult.value.reason;
        console.warn("Không lấy được thời khóa biểu từ u-SAINT:", reason);
      }

    }

    // Không tạo hồ sơ học vụ giả khi SAP không trả về dữ liệu xác thực.
    if (!profile) {
      return NextResponse.json(
        { success: false, errorCode: "USAINT_UNAVAILABLE", error: MESSAGES.USAINT_UNAVAILABLE[lang] },
        { status: 502 },
      );
    }

    // BÀN GIAO THÔNG TIN SANG SPRING BOOT BACKEND ĐỂ LƯU VÀ LẤY JWT ---
    let backendToken: string | null = null;
    let backendUserId: number | null = null;
    try {
      const backendUrl =
        process.env.SPRING_BOOT_API_URL || "http://localhost:8080";
      const springBootRes = await fetch(`${backendUrl}/api/auth/sso/usaint`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        signal: AbortSignal.timeout(20_000),
        body: JSON.stringify({
          studentId: profile.studentId,
          name: profile.name,
          department: profile.department,
          faculty: profile.faculty,
          email: profile.email,
          academicYear: profile.academicYear,
          phoneNumber: profile.phone || "",
          avatarUrl: profile.avatarUrl || "",
        }),
      });

      if (springBootRes.ok) {
        const springBootData = await springBootRes.json();
        backendToken = springBootData.token;
        backendUserId = springBootData.user?.id ?? null;
      } else {
        console.error(
          "Spring Boot /api/auth/sso/usaint trả về lỗi:",
          springBootRes.status,
        );
        return NextResponse.json(
          { success: false, errorCode: "BACKEND_UNAVAILABLE", error: MESSAGES.BACKEND_UNAVAILABLE[lang] },
          { status: 503 },
        );
      }
    } catch (backendError) {
      console.warn(
        "Không kết nối được Spring Boot (server chưa bật, timeout hoặc lỗi mạng):",
        backendError,
      );
      return NextResponse.json(
        { success: false, errorCode: "BACKEND_UNAVAILABLE", error: MESSAGES.BACKEND_UNAVAILABLE[lang] },
        { status: 503 },
      );
    }

    let timetableSessionId: string | null = null;
    const internalSecret = process.env.SPRING_BOOT_INTERNAL_SECRET;
    if (authResult.sessionCookies && timetable && internalSecret) {
      try {
        const backendUrl = process.env.SPRING_BOOT_API_URL || "http://localhost:8080";
        const sessionResponse = await fetch(`${backendUrl}/api/internal/usaint-sessions`, {
          method: "POST",
          headers: { "Content-Type": "application/json", "X-Internal-Secret": internalSecret },
          body: JSON.stringify({ sessionCookies: authResult.sessionCookies }),
        });
        if (sessionResponse.ok) {
          const sessionData = await sessionResponse.json();
          timetableSessionId = sessionData.sessionId ?? null;
        } else {
          console.warn("Không lưu được phiên thời khóa biểu ngắn hạn ở backend:", sessionResponse.status);
        }
      } catch (error) {
        console.warn("Không lưu được phiên thời khóa biểu ngắn hạn ở backend:", error);
      }
    }

    if (previousTimetableSessionId && internalSecret) {
      try {
        const backendUrl = process.env.SPRING_BOOT_API_URL || "http://localhost:8080";
        await fetch(`${backendUrl}/api/internal/usaint-sessions/${encodeURIComponent(previousTimetableSessionId)}`, {
          method: "DELETE",
          headers: { "X-Internal-Secret": internalSecret },
          cache: "no-store",
        });
      } catch {
        // Phiên cũ vẫn tự hết hạn trong backend.
      }
    }

    const response = NextResponse.json({
      success: true,
      message: MESSAGES.SUCCESS[lang],
      studentId: String(studentId).trim(),
      profile,
      token: backendToken,
      userId: backendUserId,
      timetable,
      timetables,
      timetableTerms: timetableSessionId ? timetableTerms : timetable ? [timetable.term] : [],
      timetableStatus: timetable ? "success" : "unavailable",
    });
    if (timetableSessionId || previousTimetableSessionId) {
      response.cookies.set("usaint_timetable_session", timetableSessionId ?? "", {
        httpOnly: true,
        secure: process.env.NODE_ENV === "production",
        sameSite: "lax",
        path: "/api/auth/usaint",
        maxAge: timetableSessionId ? 30 * 60 : 0,
      });
    }
    return response;
  } catch (error) {
    console.error("Lỗi hệ thống khi xử lý xác thực u-SAINT:", error);
    return NextResponse.json(
      {
        success: false,
        errorCode: "SERVER_ERROR",
        error: MESSAGES.SERVER_ERROR[lang],
      },
      { status: 500 },
    );
  }
}
