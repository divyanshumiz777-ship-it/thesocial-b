type Reply = {
  conversationId?: unknown;
  groupId?: unknown;
  deletedForEveryone?: boolean;
  deletedFor?: unknown[];
};

// A speculative lookup is not authorization to save or broadcast a quote.
export function canQuote(reply: Reply | null | undefined, field: "conversationId" | "groupId", id: unknown, user: string) {
  return !!reply && !!id && String(reply[field]) === String(id) &&
    !reply.deletedForEveryone && !reply.deletedFor?.some(value => String(value) === user);
}
