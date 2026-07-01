// @divulga/domain — CAMPAIGNS module. Single owner of campaign + campaign_group +
// campaign_coupon_v2 (record lifecycle + read). The producer RUNTIME reads campaigns
// through these read fns; the tRPC router is a thin caller.

export {
  listCampaigns,
  getCampaign,
  campaignForEstimate,
  createCampaign,
  updateCampaign,
  pauseCampaign,
  resumeCampaign,
  archiveCampaign,
  CampaignError,
} from "./service.js";
export type {
  CreateCampaignInput,
  UpdateCampaignInput,
  IntervalUnit,
  ScheduleWindowInput,
  PreviewInput,
} from "./service.js";
export { reorderRanks } from "./queue-order.js";
export type { QueueRound, RankUpdate } from "./queue-order.js";
