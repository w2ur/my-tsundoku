import { createClient } from "@supabase/supabase-js";

const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL!;
const supabaseAnonKey = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!;

export const supabase =
  typeof window !== "undefined"
    ? createClient(supabaseUrl, supabaseAnonKey, {
        // The typed code is the only way in. By default the client also accepts a
        // session from the page's address, which nothing here uses.
        auth: { detectSessionInUrl: false },
      })
    : null;
