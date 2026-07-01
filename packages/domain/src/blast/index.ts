// @divulga/domain — BLAST module. Single owner of blast + blast_group (record
// lifecycle + read). The tRPC router is a thin caller; the quick-blast fan-out
// engine (producers/blast.ts) routes its blast/blast_group WRITES through the
// seams here. Job READS are injected (the queue owns `job`).

export {
  listBlasts,
  getBlast,
  blastStatusPerGroup,
  insertBlastRecord,
  insertBlastGroup,
  eligibleBlastGroups,
} from "./service.js";
export type {
  BlastListItem,
  BlastStatusView,
  BlastJobStatus,
  BlastJobStatusReader,
} from "./service.js";
