import "dotenv/config";
import { createClient } from "@supabase/supabase-js";

const supabase = createClient(
  process.env.SUPABASE_URL,
  process.env.SUPABASE_SERVICE_KEY,
);

export const requireClientAuth = async (req, res, next) => {
  const authHeader = req.headers.authorization;
  if (!authHeader?.startsWith("Bearer ")) {
    return res.status(401).json({ error: "Unauthorized" });
  }

  const token = authHeader.split(" ")[1];

  const {
    data: { user },
    error,
  } = await supabase.auth.getUser(token);
  if (error || !user) {
    return res.status(401).json({ error: "Invalid or expired token" });
  }

  req.userId = user.id;
  req.userEmail = user.email;
  req.authUser = user;
  next();
};

// For routes that used to trust a user id from the request body. When the site sends its sign-in token,
// the guest comes from the token; without one the route falls back to the old behaviour.
// Remove this fallback (use requireClientAuth) once every live client sends the token.
export const optionalClientAuth = async (req, res, next) => {
  const authHeader = req.headers.authorization;
  if (authHeader?.startsWith("Bearer ")) {
    try {
      const {
        data: { user },
      } = await supabase.auth.getUser(authHeader.split(" ")[1]);
      if (user) {
        req.userId = user.id;
        req.userEmail = user.email;
      }
    } catch (err) {
      console.error("optionalClientAuth failed:", err.message);
    }
  }
  next();
};
