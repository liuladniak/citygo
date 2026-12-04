import "dotenv/config";
import type { NextFunction, Request, Response } from "express";
import { createClient, type User } from "@supabase/supabase-js";

const supabase = createClient(
  process.env.SUPABASE_URL as string,
  process.env.SUPABASE_SERVICE_KEY as string,
);

export type Role = "admin" | "manager" | "associate";
export type Authenticated = { user: User; role: Role | null };
type AuthedRequest = Request & { user?: User; role?: Role | null };

// Checks a Supabase access token and looks up the user's role.
// Shared by the HTTP middleware below and the Milo live-chat sockets.
export async function authenticateToken(token: string): Promise<Authenticated | null> {
  const {
    data: { user },
    error,
  } = await supabase.auth.getUser(token);
  if (error || !user) return null;

  const { data: roleData } = await supabase
    .from("user_roles")
    .select("role")
    .eq("user_id", user.id)
    .maybeSingle();

  return { user, role: (roleData?.role as Role | undefined) ?? null };
}

export async function requireAuth(req: Request, res: Response, next: NextFunction) {
  const authHeader = req.headers.authorization;
  if (!authHeader?.startsWith("Bearer ")) {
    return res
      .status(401)
      .json({ error: "Missing or invalid authorization header" });
  }

  const token = authHeader.split(" ")[1];
  const auth = await authenticateToken(token);
  if (!auth) {
    return res.status(401).json({ error: "Invalid or expired token" });
  }

  (req as AuthedRequest).user = auth.user;
  (req as AuthedRequest).role = auth.role;
  next();
}

// For public pages that show a bit more to signed-in staff (draft tours, say).
// A missing or bad token simply means "visitor"; it is never an error here.
export async function optionalAuth(req: Request, _res: Response, next: NextFunction) {
  const authHeader = req.headers.authorization;
  if (authHeader?.startsWith("Bearer ")) {
    try {
      const auth = await authenticateToken(authHeader.split(" ")[1]);
      if (auth) {
        (req as AuthedRequest).user = auth.user;
        (req as AuthedRequest).role = auth.role;
      }
    } catch (err) {
      console.error("optionalAuth failed:", (err as Error).message);
    }
  }
  next();
}

export function requireRole(...roles: Role[]) {
  return (req: Request, res: Response, next: NextFunction) => {
    const role = (req as AuthedRequest).role;
    if (!role || !roles.includes(role)) {
      return res.status(403).json({ error: "Insufficient permissions" });
    }
    next();
  };
}

// Any signed-in person with a staff role. A guest with a Supabase account has no role.
export function requireStaff(req: Request, res: Response, next: NextFunction) {
  if (!(req as AuthedRequest).role) {
    return res.status(403).json({ error: "Insufficient permissions" });
  }
  next();
}
