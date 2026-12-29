import { statusTable as aria2 } from "./aria2/map";
import { statusTable as deluge } from "./deluge/map";
import { statusTable as downloadstation } from "./downloadstation/map";
import { statusTable as freebox } from "./freebox/map";
import { statusTable as hadouken } from "./hadouken/map";
import { statusTable as jdownloader } from "./jdownloader/map";
import { statusTable as nzbget } from "./nzbget/map";
import { statusTable as nzbvortex } from "./nzbvortex/map";
import { statusTable as pyload } from "./pyload/map";
import { statusTable as qbittorrent } from "./qbittorrent/map";
import { statusTable as rqbit } from "./rqbit/map";
import { statusTable as rtorrent } from "./rtorrent/map";
import { statusTable as sabnzbd } from "./sabnzbd/map";
import { statusTable as transmission } from "./transmission/map";
import { statusTable as tribler } from "./tribler/map";
import { statusTable as utorrent } from "./utorrent/map";

/** One program: its status table and, by hand, the raw statuses that stand in it. */
interface Known {
  program: string;
  table: readonly (readonly [string | number, string])[];
  raws: string;
}

/**
 * Every raw status the adapter knows of each program. The guard of core decision K2 compares the programs situation by
 * situation, with a list of its own — a raw status that joins a table is compared there only once it stands in one of
 * its situations. Vuze reads Transmission's table, My.JDownloader JDownloader's.
 */
const KNOWN: readonly Known[] = [
  {
    program: "jdownloader",
    table: jdownloader,
    raws: `
      FinalLinkState:FINISHED FinalLinkState:FINISHED_MIRROR FinalLinkState:FINISHED_SHA256 FinalLinkState:FAILED
      FinalLinkState:FAILED_CRC32 FinalLinkState:OFFLINE FinalLinkState:PLUGIN_DEFECT
      ExtractionStatus:RUNNING ExtractionStatus:ERROR_PW ExtractionStatus:ERROR_CRC ExtractionStatus:SUCCESSFUL
      PluginProgress:DOWNLOAD PluginProgress:WAIT PluginProgress:CAPTCHA PluginProgress:HASH PluginProgress:EXTRACTION
      enabled:false skipped:true ConditionalSkipReason:WaitingSkipReason none status-text-only:Fertig`,
  },
  {
    program: "qbittorrent",
    table: qbittorrent,
    raws: `
      downloading forcedDL metaDL forcedMetaDL checkingDL checkingUP checkingResumeData allocating stalledDL queuedDL
      stoppedDL pausedDL uploading stalledUP forcedUP queuedUP stoppedUP pausedUP moving error missingFiles unknown`,
  },
  {
    program: "transmission",
    table: transmission,
    raws: `
      0:0:left 0:0:done 1:0:left 2:0:left 3:0:left 4:0:left 4:0:stalled 4:0:metadata 5:0:done 6:0:done
      4:1:left 4:2:left 6:2:done 0:2:left 0:2:done 4:3:left 0:3:done`,
  },
  {
    program: "deluge",
    table: deluge,
    raws: `
      Downloading Downloading:idle Downloading:metadata Seeding Paused Paused:done Queued Queued:done Checking Allocating
      Moving Error`,
  },
  {
    program: "sabnzbd",
    table: sabnzbd,
    raws: `
      q:Downloading q:Fetching q:Grabbing q:Propagating q:Checking q:Queued q:Paused q:Idle h:Queued h:QuickCheck
      h:Verifying h:Repairing h:Fetching h:Extracting h:Moving h:Running h:Completed h:Failed`,
  },
  {
    program: "nzbget",
    table: nzbget,
    raws: `
      q:QUEUED q:PAUSED q:DOWNLOADING q:FETCHING q:DOWNLOADING:globalPause q:PP_QUEUED q:LOADING_PARS
      q:VERIFYING_SOURCES q:REPAIRING q:VERIFYING_REPAIRED q:RENAMING q:UNPACKING q:MOVING q:POST_UNPACK_RENAMING
      q:POST_DOWNLOAD_RENAMING q:EXECUTING_SCRIPT q:PP_FINISHED q:QS_QUEUED q:QS_EXECUTING
      h:SUCCESS/ALL h:SUCCESS/UNPACK h:SUCCESS/PAR h:SUCCESS/HEALTH h:SUCCESS/GOOD h:SUCCESS/MARK
      h:WARNING/SCRIPT h:WARNING/SPACE h:WARNING/PASSWORD h:WARNING/DAMAGED h:WARNING/REPAIRABLE h:WARNING/HEALTH
      h:WARNING/SKIPPED h:FAILURE/PAR h:FAILURE/UNPACK h:FAILURE/MOVE h:FAILURE/SCAN h:FAILURE/BAD h:FAILURE/HEALTH
      h:FAILURE/FETCH h:FAILURE/INTERNAL_ERROR`,
  },
  {
    program: "aria2",
    table: aria2,
    raws: `
      active active:seed active:0 active:metadata active:check waiting waiting:seed paused paused:seed complete error`,
  },
  { program: "pyload", table: pyload, raws: "0 1 2 3 4 5 6 7 8 9 10 11 12 13 14" },
  {
    program: "rqbit",
    table: rqbit,
    raws: `
      initializing:left initializing:done live:left live:stalled live:done paused:left paused:done error:left error:done`,
  },
  {
    program: "rtorrent",
    table: rtorrent,
    raws: `
      checking hashing active:left active:stalled active:metadata active:done paused:left paused:done stopped:left
      stopped:done stopped:error closed:left closed:done closed:error`,
  },
  {
    program: "tribler",
    table: tribler,
    raws: `
      ALLOCATING_DISKSPACE WAITING_FOR_HASHCHECK HASHCHECKING METADATA DOWNLOADING DOWNLOADING:idle SEEDING STOPPED
      STOPPED:done STOPPED_ON_ERROR LOADING CIRCUITS EXIT_NODES MOVING QUEUED QUEUED:done`,
  },
  {
    program: "utorrent",
    table: utorrent,
    raws: `
      Status_Paused Status_Paused:done Status_Up Status_Down Status_Down:idle Status_Down:metadata Status_Checking
      Status_Error Status_Queued_Up Status_Queued_Down Status_Completed Status_Incomplete`,
  },
  {
    program: "hadouken",
    table: hadouken,
    raws: `
      Status_Error Status_Checking Status_Paused Status_Paused:done Status_Up Status_Down Status_Down:idle
      Status_Down:metadata Status_Queued_Up Status_Queued_Down`,
  },
  {
    program: "downloadstation",
    table: downloadstation,
    raws: `
      waiting downloading downloading:idle downloading:metadata paused paused:done finishing finished hash_checking
      seeding filehosting_waiting extracting error`,
  },
  {
    program: "nzbvortex",
    table: nzbvortex,
    raws: "0 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 19 20 21 22 23 24 paused",
  },
  {
    program: "freebox",
    table: freebox,
    raws: `
      stopped stopped:done stopping queued starting downloading downloading:idle downloading:metadata checking
      checking:nzb repairing extracting seeding done error retry`,
  },
];

describe("the raw statuses of every program", () => {
  it.each(KNOWN)("are the ones listed here for $program", ({ table, raws }) => {
    expect(
      table.map(([raw]) => String(raw)).sort(),
      "a new raw status belongs into a situation of the guard of K2 too (src/decisions/k2.test.ts)",
    ).toEqual(raws.trim().split(/\s+/).sort());
  });
});
