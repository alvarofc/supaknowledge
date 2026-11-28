// Who may use Ask. Demo visitors may not (unless KF_ASK_ANONYMOUS=true, see askAllowsAnonymous): an anonymous session
// says so in its JWT, and a visitor who converted the anonymous account is still one for the database
// (public.am_demo_visitor(), which reads private.demo_visitors).
import type { Supa } from "@/lib/supabase/client";
import type { SessionUser } from "@/server/supabase.server";
import { askAllowsAnonymous } from "./config.server";

/** True when Ask must refuse this person. A failed check refuses (it throws), so a demo visitor is never let through. */
export async function askRefusesDemoVisitor(supabase: Supa, user: SessionUser): Promise<boolean> {
  if (askAllowsAnonymous()) return false;
  if (user.isAnonymous) return true;
  const { data, error } = await supabase.rpc("am_demo_visitor");
  if (error) throw new Error(`Could not check your account: ${error.message}`);
  return data === true;
}
