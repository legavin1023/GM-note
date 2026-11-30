import { createClient } from "npm:@supabase/supabase-js@2.116.0";
import { createImageReadHandler } from "./handler.mjs";

Deno.serve(
  createImageReadHandler({
    createClient,
    env: (name: string) => Deno.env.get(name),
    log: (fields: Record<string, unknown>) =>
      console.info(JSON.stringify(fields)),
  })
);
