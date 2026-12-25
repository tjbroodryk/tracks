import { gcp } from "./gcp";
import { railway } from "./railway";
import type { Provider } from "./types";

export const providers: Provider[] = [gcp, railway];
