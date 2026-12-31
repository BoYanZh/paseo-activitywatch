import { defineSubscription } from "@getpaseo/plugin";
import { z } from "zod";

export const focus = defineSubscription({
  name: "focus.watch",
  input: z.object({}),
  event: z.object({}),
});
