import { supabase } from "../supabase";
import {
  createPrivateImageReader,
  createImageTransport,
  bindImageAuth,
} from "./privateImageReader.mjs";

export const privateImages = createPrivateImageReader({
  getSession: () => supabase.auth.getSession(),
  invoke: createImageTransport({
    baseUrl: process.env.VUE_APP_SUPABASE_URL,
    apiKey: process.env.VUE_APP_SUPABASE_ANON_KEY,
  }),
  createObjectURL: (blob) => URL.createObjectURL(blob),
  revokeObjectURL: (url) => URL.revokeObjectURL(url),
});

bindImageAuth(privateImages, supabase.auth);
