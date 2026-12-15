import { describe, expect, it, vi, afterEach } from "vitest";
import { requireAdmin } from "../src/middleware/adminMiddleware.ts";
import { ADMIN_EMAIL } from "../src/lib/admin.ts";
import { adminListTickets } from "../src/controllers/supportController.ts";
import mongoose from "mongoose";
import AiContentReport from "../src/models/AiContentReport.ts";
import AuditLog from "../src/models/AuditLog.ts";
import { getAdminReports, resolveAiReport } from "../src/controllers/adminController.ts";
import SupportTicket from "../src/models/SupportTicket.ts";
import UserReport from "../src/models/UserReport.ts";

function context(query: Record<string, string>, email?: string) {
  return {
    get: () => email ? { email } : undefined,
    req: { query: (key: string) => query[key] },
    json: (body: unknown, status = 200) => ({ body, status }),
  } as any;
}

afterEach(() => { vi.restoreAllMocks(); });

describe("admin dashboard", () => {
  it("requires the authenticated admin for queue access", async () => {
    const next = vi.fn();
    for (const email of [undefined, "ordinary@example.org"]) {
      expect(await requireAdmin(context({}, email), next)).toMatchObject({ status: 403 });
    }
    expect(next).not.toHaveBeenCalled();
    await requireAdmin(context({}, ADMIN_EMAIL), next);
    expect(next).toHaveBeenCalledOnce();
  });
  it("only resolves pending AI reports and audits the decision without copying content", async () => {
    const id = "507f1f77bcf86cd799439011";
    const ctx = context({});
    ctx.req.param = () => ({reportId:id});
    ctx.req.json = async () => ({status:"reviewed"});
    ctx.get = () => ({id:"reviewer"});
    vi.spyOn(mongoose.connection, "transaction").mockImplementation(async fn => fn({} as any));
    const lean = vi.fn().mockResolvedValueOnce({_id:id, status:"reviewed"}).mockResolvedValueOnce(null);
    const update = vi.spyOn(AiContentReport,"findOneAndUpdate").mockReturnValue({
      select: () => ({ lean }),
    } as any);
    const audit = vi.spyOn(AuditLog,"create").mockResolvedValue([] as any);
    expect(await resolveAiReport(ctx)).toMatchObject({status:200});
    expect(update.mock.calls[0][0]).toEqual({_id:id,status:"pending"});
    expect(audit.mock.calls[0][0]).toEqual([{scope:"platform",targetType:"ai_report",targetId:id,
      performedBy:"reviewer",action:"ai_report_reviewed"}]);
    expect(await resolveAiReport(ctx)).toMatchObject({status:409});
    expect(audit).toHaveBeenCalledOnce();
  });
  it("rejects invalid queue filters", async () => {
    expect(await adminListTickets(context({category:"invalid"}))).toMatchObject({status:400});
    expect(await getAdminReports(context({page:"-1"}))).toMatchObject({status:400});
    expect(await getAdminReports(context({status:"invalid"}))).toMatchObject({status:400});
  });
  it("filters suggestions before pagination", async () => {
    const chain = { sort: vi.fn().mockReturnThis(), limit: vi.fn().mockReturnThis(),
      select: vi.fn().mockReturnThis(), populate: vi.fn().mockReturnThis(), lean: async () => [] };
    const find = vi.spyOn(SupportTicket, "find").mockReturnValue(chain as any);
    vi.spyOn(SupportTicket, "aggregate").mockResolvedValue([]);
    await adminListTickets(context({category:"feature_request", status:"open"}));
    expect(find).toHaveBeenCalledWith({category:"feature_request", status:"open"});
  });
  it("paginates reports without losing the lookahead row to severity sorting", async () => {
    const chain = { sort: vi.fn().mockReturnThis(), limit: vi.fn().mockReturnThis(),
      skip: vi.fn().mockReturnThis(), populate: vi.fn().mockReturnThis(),
      lean: async () => [{_id:"a"}, {_id:"b",triage:{severity:"high"}}] };
    vi.spyOn(UserReport,"find").mockReturnValue(chain as any);
    expect(await getAdminReports(context({page:"2",limit:"1"}))).toMatchObject({
      body: { reports:[{_id:"a"}], count:1, hasMore:true },
    });
    expect(chain.skip).toHaveBeenCalledWith(1);
    expect(chain.limit).toHaveBeenCalledWith(2);
  });
});
