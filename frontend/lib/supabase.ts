import { createClient } from '@supabase/supabase-js'

const supabaseUrl = process.env.NEXT_SUPABASE_URL!
// Server-only client. Prefer the service-role key so reads/writes keep working
// once RLS is enabled on the exposed tables (service role bypasses RLS); fall
// back to the anon key for local/dev where the service key may be unset. This
// module is only imported by server-side API routes — the key is never exposed
// to the browser (neither var is NEXT_PUBLIC_).
const supabaseKey = process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.NEXT_SUPABASE_ANON_KEY!

export const supabase = createClient(supabaseUrl, supabaseKey, {
  auth: {
    autoRefreshToken: false,
    persistSession: false,
  },
})