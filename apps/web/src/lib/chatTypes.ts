import type { Order, Preview, SearchResult, ToolEvent } from "../api.ts";
import type { ExtractedRequirements } from "./requirements.ts";

export interface ChatTurn {
  id: number;
  who: "user" | "genie";
  userQuery?: string;
  text?: string;
  error?: boolean;
  retryable?: boolean;
  failoverNotice?: string;
  tools: ToolEvent[];
  preview?: Preview;
  big?: boolean;
  order?: Order;
  orders?: Order[];
  cancelChoices?: string[];
  /** Live override when the user edits requirements directly in "Genie's understanding". */
  editedReq?: ExtractedRequirements;
  editedSearch?: SearchResult;
  updatingSearch?: boolean;
}
