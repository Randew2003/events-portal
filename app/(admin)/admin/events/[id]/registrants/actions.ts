"use server";

import { revalidatePath } from "next/cache";
import { z } from "zod";

import { writeAdminAuditLog } from "@/app/utils/audit";
import { createClient } from "@/lib/supabase/server";

export async function toggleAttendanceOnServer(
  id: string,
  attended: boolean,
) {
  const supabase = await createClient();

  const {
    data: { user },
  } = await supabase.auth.getUser();

  if (!user) {
    throw new Error("Not authenticated");
  }

  const { data: profile } = await supabase
    .from("profiles")
    .select("is_admin")
    .eq("id", user.id)
    .single();

  if (!profile?.is_admin) {
    throw new Error("Not authorized");
  }

  const { error } = await supabase
    .from("event_registrations")
    .update({ attended })
    .eq("id", id);

  if (error) {
    throw error;
  }

  await writeAdminAuditLog({
    action: "REGISTRATION_ATTENDANCE_UPDATED",
    targetType: "registration",
    targetId: id,
    details: {
      attended,
    },
  });
}

type RestoreRegistrationResult =
  | { ok: true }
  | {
      ok: false;
      error:
        | "NOT_AUTHENTICATED"
        | "NOT_AUTHORIZED"
        | "NOT_RESTORABLE"
        | "EVENT_FULL"
        | "UNKNOWN_ERROR";
    };

export async function restoreRegistrationOnServer(
  registrationId: string,
): Promise<RestoreRegistrationResult> {
  const parsedId = z.string().uuid().safeParse(registrationId);
  if (!parsedId.success) {
    return { ok: false, error: "NOT_RESTORABLE" };
  }

  const supabase = await createClient();
  const {
    data: { user },
    error: authError,
  } = await supabase.auth.getUser();

  if (authError || !user) {
    return { ok: false, error: "NOT_AUTHENTICATED" };
  }

  const { data: profile, error: profileError } = await supabase
    .from("profiles")
    .select("is_admin")
    .eq("id", user.id)
    .single();

  if (profileError || !profile?.is_admin) {
    return { ok: false, error: "NOT_AUTHORIZED" };
  }

  // The RPC checks authorization again, enforces capacity and writes the audit
  // log in one transaction. Use the caller's session, never a service-role key.
  const { data: restored, error } = await supabase.rpc(
    "restore_event_registration",
    { p_registration_id: parsedId.data },
  );

  if (error) {
    if (error.code === "P0001" && error.message === "EVENT_FULL") {
      return { ok: false, error: "EVENT_FULL" };
    }
    if (error.code === "42501") {
      return { ok: false, error: "NOT_AUTHORIZED" };
    }
    console.error("Error restoring registration", error);
    return { ok: false, error: "UNKNOWN_ERROR" };
  }

  if (!restored) {
    return { ok: false, error: "NOT_RESTORABLE" };
  }

  revalidatePath("/(admin)/admin/events/[id]/registrants", "page");
  revalidatePath("/admin/events");
  revalidatePath("/admin/audit-logs");
  revalidatePath("/");
  revalidatePath("/events");
  revalidatePath("/(public)/events/[slug]", "page");
  revalidatePath("/my-events");

  return { ok: true };
}
