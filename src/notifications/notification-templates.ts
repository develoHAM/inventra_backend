import type { MemberRoleCode } from '../profiles/member-rules';
import type { MemberLeftEvent } from './notification-events';

export interface RenderedMessage {
  subject: string;
  body: string;
}

/** Korean role names. A Record over the union: a missing role won't compile. */
const ROLE_LABELS_KO: Record<MemberRoleCode, string> = {
  OWNER: '대표',
  MANAGER: '매니저',
  STAFF: '직원',
};

export const notificationTemplates = {
  // Called twice by email verification: once with the code (sent), once
  // with '******' (the placeholder stored in the notifications table).
  emailVerificationCode: (code: string): RenderedMessage => ({
    subject: '[Inventra] 이메일 인증번호',
    body: `인증번호 [${code}]를 입력해 주세요. 10분 안에 입력해야 합니다. 본인이 요청하지 않았다면 이 메일을 무시해 주세요.`,
  }),
  // the RESET_PASSWORD email code: its own wording, so nobody mistakes it for sign-up's
  passwordResetCode: (code: string): RenderedMessage => ({
    subject: '[Inventra] 비밀번호 재설정 인증번호',
    body: `비밀번호 재설정 인증번호 [${code}]를 입력해 주세요. 10분 안에 입력해야 합니다. 본인이 요청하지 않았다면 이 메일을 무시해 주세요.`,
  }),
  companyApproved: (companyName: string): RenderedMessage => ({
    subject: `[Inventra] 회사 가입이 승인되었습니다`,
    body: `${companyName} 회사의 가입이 승인되었습니다. 이제 Inventra에 로그인할 수 있습니다.`,
  }),
  // 반려, not 거절 (the user's wording); the message, when written, on a second line
  companyRefused: (
    companyName: string,
    reason: string | null,
  ): RenderedMessage => ({
    subject: '[Inventra] 회사 가입 요청이 반려되었습니다',
    body:
      `${companyName} 회사 가입 요청이 반려되었습니다. 사업자등록증을 확인한 뒤 다시 요청해 주세요.` +
      (reason === null ? '' : `\n반려 사유: ${reason}`),
  }),
  companyRegistered: (companyName: string): RenderedMessage => ({
    subject: '[Inventra] 새 회사 가입 승인 요청',
    body: `${companyName} 회사가 가입을 신청했습니다. 관리자 화면에서 승인해 주세요.`,
  }),
  memberJoinRequested: (
    memberName: string,
    companyName: string,
  ): RenderedMessage => ({
    subject: '[Inventra] 새 구성원 가입 요청',
    body: `${memberName}님이 ${companyName}에 가입을 요청했습니다. 역할을 지정해 승인해 주세요.`,
  }),
  memberApproved: (companyName: string): RenderedMessage => ({
    subject: '[Inventra] 가입이 승인되었습니다',
    body: `${companyName}의 구성원으로 승인되었습니다. 이제 Inventra에 로그인할 수 있습니다.`,
  }),
  memberBranchAdded: (
    companyName: string,
    cornerName: string,
  ): RenderedMessage => ({
    subject: '[Inventra] 새 지점에 배정되었습니다',
    body: `${companyName}의 ${cornerName} 지점에 배정되었습니다.`,
  }),
  memberBranchRemoved: (
    companyName: string,
    cornerName: string,
  ): RenderedMessage => ({
    subject: '[Inventra] 지점 배정이 해제되었습니다',
    body: `${companyName}의 ${cornerName} 지점 배정이 해제되었습니다.`,
  }),
  memberBranchClosed: (
    companyName: string,
    cornerName: string,
  ): RenderedMessage => ({
    subject: '[Inventra] 소속 지점이 삭제되었습니다',
    body: `${companyName}의 ${cornerName} 지점이 삭제되어 해당 지점 배정이 해제되었습니다.`,
  }),
  memberLeft: (
    companyName: string,
    memberName: string,
    reason: MemberLeftEvent['reason'],
  ): RenderedMessage => ({
    subject: '[Inventra] 구성원이 회사를 떠났습니다',
    body:
      reason === 'REMOVED'
        ? `${memberName}님이 ${companyName}의 구성원에서 제외되었습니다.`
        : `${memberName}님이 ${companyName}을(를) 떠났습니다.`,
  }),
  memberRemoved: (companyName: string): RenderedMessage => ({
    subject: '[Inventra] 회사 구성원에서 제외되었습니다',
    body: `${companyName}의 구성원에서 제외되었습니다. 다시 함께하려면 초대 코드로 가입을 요청해 주세요.`,
  }),
  // 반려, not 거절: a request sent back (the user's wording)
  // the message, when written, on a second line (as companyRefused)
  memberDeclined: (
    companyName: string,
    reason: string | null,
  ): RenderedMessage => ({
    subject: '[Inventra] 가입 요청이 반려되었습니다',
    body:
      `${companyName} 가입 요청이 반려되었습니다. 다시 요청하려면 초대 코드로 가입을 요청해 주세요.` +
      (reason === null ? '' : `\n반려 사유: ${reason}`),
  }),
  memberRoleChanged: (
    companyName: string,
    roleCode: MemberRoleCode,
  ): RenderedMessage => ({
    subject: '[Inventra] 역할이 변경되었습니다',
    body: `${companyName}에서 회원님의 역할이 ${ROLE_LABELS_KO[roleCode]}(으)로 변경되었습니다.`,
  }),
  orderCreated: (
    cornerName: string,
    orderTitle: string,
    itemCount: number,
  ): RenderedMessage => ({
    subject: '[Inventra] 새 발주가 등록되었습니다',
    body: `${cornerName} 코너에 발주 "${orderTitle}"(${itemCount}개 품목)가 등록되었습니다.`,
  }),
  auditApplied: (
    cornerName: string,
    auditTitle: string,
    itemCount: number,
  ): RenderedMessage => ({
    subject: '[Inventra] 재고 실사가 반영되었습니다',
    body: `${cornerName} 코너의 실사 "${auditTitle}"(${itemCount}개 품목)가 재고에 반영되었습니다.`,
  }),
  stockBelowTarget: (
    cornerName: string,
    productName: string,
    availableQuantity: number,
    targetStockQuantity: number,
  ): RenderedMessage => ({
    subject: '[Inventra] 재고 부족 알림',
    body: `${cornerName} 코너의 ${productName} 가용 재고가 ${availableQuantity}개로 목표 수량(${targetStockQuantity}개)보다 적습니다.`,
  }),
  passwordReset: (): RenderedMessage => ({
    subject: '[Inventra] 비밀번호가 변경되었습니다',
    body: '계정의 비밀번호가 변경되었고, 모든 기기에서 로그아웃되었습니다. 본인이 변경하지 않았다면 즉시 비밀번호 찾기로 비밀번호를 다시 설정하고 회사 관리자에게 알려 주세요.',
  }),
  reuseDetected: (): RenderedMessage => ({
    subject: '[Inventra] 보안을 위해 모든 기기에서 로그아웃되었습니다',
    body: '계정의 로그인 정보가 다른 곳에서 함께 사용된 것으로 보여, 안전을 위해 모든 기기에서 로그아웃했습니다. 다시 로그인해 주세요. 본인이 한 일이 아니라면 비밀번호를 재설정해 주세요.',
  }),
  phoneChanged: (): RenderedMessage => ({
    subject: '[Inventra] 전화번호가 변경되었습니다',
    body: '계정의 전화번호가 변경되었고, 다른 모든 기기에서 로그아웃되었습니다. 본인이 변경하지 않았다면 즉시 비밀번호를 재설정하고 회사 관리자에게 알려 주세요.',
  }),
  emailLookedUp: (): RenderedMessage => ({
    subject: '[Inventra] 로그인 이메일 조회 안내',
    body: '전화번호로 Inventra 로그인 이메일이 조회되었습니다. 이 메일을 받은 주소가 로그인 이메일입니다. 비밀번호를 잊으셨다면 앱의 비밀번호 재설정에서 이 주소로 인증번호를 받아 주세요. 본인이 조회하지 않았다면 아무것도 바뀌지 않으니 무시하셔도 됩니다.',
  }),
};
