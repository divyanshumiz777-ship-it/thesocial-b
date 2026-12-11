/**
 * Socket event names for the college platform (CLAUDE.md §8), `domain:action`
 * style. Mirrored in frontend/lib/platformEvents.ts and
 * mobile/src/lib/platformEvents.ts — keep all three identical.
 */
export const PLATFORM_EVENTS = {
  CRUSH_MATCHED: "crush:matched",
  MEDIA_STATE: "media:state",

  OPEN_JOIN: "open:join",
  OPEN_LEAVE: "open:leave",
  OPEN_WAITING: "open:waiting",
  OPEN_MATCHED: "open:matched",
  OPEN_NEXT: "open:next",
  OPEN_ENDED: "open:ended",
  OPEN_SHOW: "open:show",
  OPEN_SHOWN: "open:shown",
  OPEN_UNBLUR: "open:unblur",
  OPEN_FRIEND: "open:friend",
  OPEN_FRIEND_PENDING: "open:friend-pending",
  OPEN_FRIENDED: "open:friended",
  OPEN_MESSAGE: "open:message",
  OPEN_TYPING: "open:typing",
  OPEN_REPORT: "open:report",
  OPEN_ERROR: "open:error",
  REPORT_ACK: "report:ack",

  RTC_OFFER: "rtc:offer",
  RTC_ANSWER: "rtc:answer",
  RTC_ICE: "rtc:ice",
} as const;

export type PlatformEventName = (typeof PLATFORM_EVENTS)[keyof typeof PLATFORM_EVENTS];
