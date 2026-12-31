// Rechnungen → Überweisungen (Mathis 31.12.). Logik in main.ts/parse.ts im eigenen Repo, fest gepinnt.
import { extractText, getDocumentProxy } from "npm:unpdf@0.12.1";
import { handle } from "https://raw.githubusercontent.com/eventkitchen/eventkitchen-app-test/COMMIT/supabase/functions/rechnung/main.ts";
Deno.serve((req) => handle(req, { extractText, getDocumentProxy }));
