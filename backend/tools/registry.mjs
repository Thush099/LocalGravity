import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { addLearnedRules, LEARNED_FIXES_DOC, normalizeToolCall, redactSecrets } from '../agent/self-improver.mjs';
import {
  invalidateKnowledgeCache,
  isMemoryName,
  listKnowledge,
  readKnowledge,
  saveKnowledge,
  searchKnowledge,
  updateMemory,
} from '../knowledge-engine.mjs';
import { assertHostResolvesPublic, assertPublicHttpUrl, readCappedText, safePublicFetch } from '../net-guard.mjs';
import { invalidateSkillsCache, listSkills, readSkill, saveSkill } from '../skills-engine.mjs';
import { getRuntimePaths } from '../state/paths.mjs';
import { keepReplacedFile, recordFileMoves, undoFileMoves } from '../state/file-journal.mjs';
import { runAppleScriptTool } from './applescript-tool.mjs';
import { calculateTool } from './calc-tool.mjs';
import { runCommandTool } from './exec-tool.mjs';
import { buildCompactDiff, editFileTool, fileText, listDir, moveFileTool, planEdit, planMoves, readFileTool, searchFilesTool, writeFileTool } from './fs-tools.mjs';
import { inspectMediaTool } from './media-tool.mjs';
import { downloadMediaTool } from './download-tool.mjs';
import { readDocumentTool } from './doc-tool.mjs';
import {
  copyToClipboardTool,
  manageNotesTool,
  openAppTool,
  openUrlTool,
  pasteFromClipboardTool,
  runShortcutTool,
  setReminderTool,
  showNotificationTool,
  spotlightSearchTool,
  takeScreenshotTool,
} from './macos-tool.mjs';
import { pageText, searchWebTool } from './web-tool.mjs';
import { updatePlanTool } from './plan-tool.mjs';
import { SETTINGS_BLOCK_REASON, classifyCommand, classifyFileWrite, expandUserPath, gitRepoRunsPrograms, isLibraryPath, privatePathMatcher, runsLater } from './safety.mjs';
import {
  deleteScheduleEntry,
  entriesForDate,
  loadSchedule,
  upsertScheduleEntry,
} from '../schedule.mjs';
import { gitTool } from './git-tool.mjs';
import { isReadOnlyQuery, sqliteTool } from './sqlite-tool.mjs';
import { dockerTool } from './docker-tool.mjs';
import { delegateTaskTool, swarmTasksTool, verifyTaskTool } from './agent-tool.mjs';
import { collectSystemMetrics, summarizeSystemMetrics } from '../system-monitor.mjs';

export const TOOL_DEFINITIONS = [
  {
    type: 'function',
    function: {
      name: 'list_dir',
      description: 'List files and subdirectories inside a folder with file sizes.',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Directory path (supports ~).' },
          recursive: { type: 'boolean', description: 'Walk subdirectories recursively.' },
          max_entries: { type: 'number', description: 'Maximum entries to list (default 120).' },
        },
        required: ['path'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'read_file',
      description: 'Read a text/code/config file with line numbers.',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string' },
          start_line: { type: 'number' },
          end_line: { type: 'number' },
        },
        required: ['path'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'read_document',
      description: 'Extract text from a document that read_file cannot parse: Word (.docx/.doc), RTF, ODT, HTML, webarchive, or plain text. PDFs work if poppler is installed. Use to read or summarize documents.',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string' },
          max_chars: { type: 'number' },
        },
        required: ['path'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'write_file',
      description: 'Create or overwrite a text file.',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string' },
          content: { type: 'string' },
          overwrite: { type: 'boolean' },
        },
        required: ['path', 'content'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'edit_file',
      description: 'Replace an exact text snippet inside an existing file. By default the target must appear exactly once — include more surrounding context to make it unique. Pass replace_all: true to intentionally replace every occurrence (e.g. a rename).',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string' },
          target: { type: 'string' },
          replacement: { type: 'string' },
          replace_all: { type: 'boolean', description: 'Replace every occurrence of the target. Default false, which requires a unique match.' },
        },
        required: ['path', 'target', 'replacement'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'move_file',
      description: 'Move or rename files/folders to new paths. Pass source+destination for one move, or a moves array to move many files in one call (much faster for organizing). No shell quoting needed.',
      parameters: {
        type: 'object',
        properties: {
          source: { type: 'string' },
          destination: { type: 'string' },
          overwrite: { type: 'boolean' },
          moves: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                source: { type: 'string' },
                destination: { type: 'string' },
                overwrite: { type: 'boolean' },
              },
            },
            description: 'Batch of {source, destination} moves to apply in one call.',
          },
        },
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'undo_file_moves',
      description: 'Reverse recent move_file operations (e.g. undo a file organization), restoring files to their original paths. Skips any move that can no longer be reversed safely.',
      parameters: {
        type: 'object',
        properties: {
          count: { type: 'number', description: 'How many recent moves to reverse (default 1).' },
        },
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'search_files',
      description: 'Search filenames and file text recursively under a folder.',
      parameters: {
        type: 'object',
        properties: {
          root: { type: 'string' },
          query: { type: 'string' },
          glob: { type: 'string', description: 'Optional extension filter like *.md or *.mp4' },
        },
        required: ['root', 'query'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'run_command',
      description: 'Run a zsh shell command on macOS (ffmpeg, magick, sips, osascript, find, python3, etc.).',
      parameters: {
        type: 'object',
        properties: {
          command: { type: 'string' },
          cwd: { type: 'string' },
          timeout_ms: { type: 'number' },
        },
        required: ['command'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'run_applescript',
      description: 'Run an AppleScript via osascript for deep macOS automation (Finder, Notes, Safari, System Events). Always requires approval.',
      parameters: {
        type: 'object',
        properties: {
          script: { type: 'string', description: 'The AppleScript source to run.' },
          timeout_ms: { type: 'number' },
        },
        required: ['script'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'calculate',
      description: 'Evaluate an arithmetic expression safely (supports + - * / % ^, parentheses, sqrt/abs/round/log, pi/e). No shell, no eval.',
      parameters: {
        type: 'object',
        properties: {
          expression: { type: 'string', description: 'The arithmetic expression to evaluate.' },
        },
        required: ['expression'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'update_plan',
      description: 'Publish the current multi-step task checklist so the user can watch progress. Call it once at the start and update step statuses as you go.',
      parameters: {
        type: 'object',
        properties: {
          steps: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                text: { type: 'string', description: 'Short step description.' },
                status: { type: 'string', enum: ['pending', 'active', 'done'], description: 'Current status.' },
              },
              required: ['text'],
            },
          },
        },
        required: ['steps'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'copy_to_clipboard',
      description: 'Copy text to the macOS clipboard (pbcopy) so the user can paste it anywhere.',
      parameters: {
        type: 'object',
        properties: { text: { type: 'string', description: 'Text to copy.' } },
        required: ['text'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'paste_from_clipboard',
      description: 'Read the current macOS clipboard text (pbpaste).',
      parameters: { type: 'object', properties: {} },
    },
  },
  {
    type: 'function',
    function: {
      name: 'show_notification',
      description: 'Show a macOS notification banner (title + message).',
      parameters: {
        type: 'object',
        properties: {
          title: { type: 'string', description: 'Notification title (default: LocalGravity).' },
          message: { type: 'string', description: 'Notification body.' },
        },
        required: ['message'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'open_app',
      description: 'Open a macOS application by name (e.g. Safari, Notes, Finder).',
      parameters: {
        type: 'object',
        properties: { name: { type: 'string', description: 'Application name.' } },
        required: ['name'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'run_shortcut',
      description: 'Run an existing macOS Shortcut by name (Shortcuts app). Turns every user Shortcut into an agent capability. Always requires approval.',
      parameters: {
        type: 'object',
        properties: {
          name: { type: 'string', description: 'Shortcut name.' },
          input: { type: 'string', description: 'Optional text input piped to the Shortcut.' },
        },
        required: ['name'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'set_reminder',
      description: 'Show a one-shot macOS notification reminder after N seconds (fires in the background).',
      parameters: {
        type: 'object',
        properties: {
          seconds: { type: 'number', description: 'Delay in seconds before the reminder fires.' },
          message: { type: 'string', description: 'Reminder text.' },
        },
        required: ['seconds', 'message'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'inspect_media',
      description: 'Visually inspect a photo or extract a video frame so you can see and verify edits.',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string' },
          timestamp_sec: { type: 'number', description: 'Optional video timestamp in seconds.' },
        },
        required: ['path'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'download_media',
      description: 'Download a media file (audio or video) from a URL via yt-dlp — SoundCloud, YouTube, Vimeo, movies, and other sites. Saves into one folder, bounded and with a timeout. Use when the user asks to download a song, track, video, or movie.',
      parameters: {
        type: 'object',
        properties: {
          url: { type: 'string', description: 'The http(s) URL of the media to download.' },
          output_dir: { type: 'string', description: 'Optional folder to save into (default ~/Downloads).' },
          audio_only: { type: 'boolean', description: 'Extract audio only (mp3) instead of downloading the video.' },
          max_items: { type: 'number', description: 'Max items to download for a playlist (1-10, default 1).' },
        },
        required: ['url'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'list_skills',
      description: 'List installed reusable skills.',
      parameters: { type: 'object', properties: {} },
    },
  },
  {
    type: 'function',
    function: {
      name: 'read_skill',
      description: 'Read full instructions and recipes for an installed skill by name.',
      parameters: {
        type: 'object',
        properties: { name: { type: 'string' } },
        required: ['name'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'save_skill',
      description: 'Install, create, or update a reusable SKILL.md workflow and optional helper scripts.',
      parameters: {
        type: 'object',
        properties: {
          name: { type: 'string', description: 'Lowercase hyphenated slug.' },
          description: { type: 'string' },
          triggers: { type: 'array', items: { type: 'string' } },
          content: { type: 'string', description: 'Markdown instructions without YAML frontmatter.' },
          extra_files: {
            type: 'object',
            description: 'Optional relative paths to helper scripts inside the skill folder (e.g. {"scripts/run.py": "..."}).',
            additionalProperties: { type: 'string' },
          },
        },
        required: ['name', 'description', 'content'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'self_improve',
      description: 'Record a mistake-prevention rule into LEARNED_FIXES.md and optionally program a reusable skill or helper script so you never repeat a mistake.',
      parameters: {
        type: 'object',
        properties: {
          mistake: { type: 'string', description: 'What failed or caused friction.' },
          fix: { type: 'string', description: 'Verified command, code pattern, or rule that solves it.' },
          skill_name: { type: 'string', description: 'Optional lowercase hyphenated skill slug to create or update.' },
          skill_content: { type: 'string', description: 'Optional markdown instructions for the skill.' },
          helper_scripts: {
            type: 'object',
            description: 'Optional relative script files to bundle inside the skill (e.g. {"scripts/fix.sh": "..."}).',
            additionalProperties: { type: 'string' },
          },
        },
        required: ['mistake', 'fix'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'fetch_url',
      description: 'Fetch plain text/markdown content from a public HTTP/HTTPS URL (docs, raw GitHub SKILL.md, guides).',
      parameters: {
        type: 'object',
        properties: {
          url: { type: 'string' },
        },
        required: ['url'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'list_knowledge',
      description: 'List documents in your local Knowledge Base & Memory.',
      parameters: { type: 'object', properties: {} },
    },
  },
  {
    type: 'function',
    function: {
      name: 'search_knowledge',
      description: 'Search user Knowledge Base documents and MEMORY.md by keyword.',
      parameters: {
        type: 'object',
        properties: { query: { type: 'string' } },
        required: ['query'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'read_knowledge',
      description: 'Read a specific Knowledge Base document or MEMORY.',
      parameters: {
        type: 'object',
        properties: { name: { type: 'string' } },
        required: ['name'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'save_knowledge',
      description:
        'Remember something for later chats. For a fact or preference about the user, use name MEMORY with one short line; it is added to what is saved. Any other name creates or replaces a document.',
      parameters: {
        type: 'object',
        properties: {
          name: { type: 'string' },
          title: { type: 'string' },
          tags: { type: 'array', items: { type: 'string' } },
          content: { type: 'string' },
          remove: { type: 'string', description: 'MEMORY only: words from a saved line to forget or correct.' },
        },
        required: ['name', 'content'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'system_stats',
      description:
        'Snapshot this Mac\'s CPU, memory, GPU, storage, and top processes. Read-only; use it before/after heavy jobs or when the user asks how the Mac is doing.',
      parameters: {
        type: 'object',
        properties: {
          include_processes: {
            type: 'boolean',
            description: 'Include the top processes list (default true).',
          },
        },
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'network_usage',
      description:
        'Report network and data usage: per-app byte counts (top talkers), total internet bytes this month and today, and per-interface kernel counters. Read-only; use when the user asks about data usage, bandwidth, which app is using the network, or monthly consumption.',
      parameters: {
        type: 'object',
        properties: {
          include_apps: { type: 'boolean', description: 'Include per-app top talkers (default true).' },
          limit: { type: 'number', description: 'How many apps to list (default 8).' },
        },
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'speed_test',
      description:
        'Measure live internet download speed in megabits per second via a short timed throughput test. Read-only; use when the user asks about internet, connection, or download speed.',
      parameters: {
        type: 'object',
        properties: {
          seconds: { type: 'number', description: 'Test window in seconds (default 4, max 10).' },
        },
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'world_news',
      description:
        'Gather the top world-news headlines from the BBC and NYT world feeds, clustering related stories so a major global event surfaces once. Read-only; use when the user asks what is happening in the world, top news, or a news summary.',
      parameters: {
        type: 'object',
        properties: {
          count: { type: 'number', description: 'How many top stories to return (default 3).' },
        },
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'read_email',
      description:
        "Read today's email messages (senders and subjects) from Apple Mail on this Mac. Permission-gated by macOS Automation; read-only. Use when the user asks about their email or inbox today.",
      parameters: {
        type: 'object',
        properties: {
          limit: { type: 'number', description: 'Maximum messages to return (default 25).' },
        },
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'daily_briefing',
      description:
        "Gather the material for a morning briefing: the day's weather, top world news, and today's email. Read-only. Use when the user asks for a daily briefing, a morning summary, or 'summarize my day'. The model turns the gathered material into a friendly summary.",
      parameters: {
        type: 'object',
        properties: {
          count: { type: 'number', description: 'How many top news stories to include (default 3).' },
        },
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'large_files',
      description:
        'Find the largest files in folders to free up disk space. Read-only; reports sizes and ages, never deletes. Defaults to Downloads, Desktop, and Documents.',
      parameters: {
        type: 'object',
        properties: {
          folders: {
            type: 'array',
            items: { type: 'string' },
            description: 'Folder names or paths to scan (e.g. ["Downloads","~/Movies"]). Defaults to common user folders.',
          },
          limit: {
            type: 'number',
            description: 'How many of the largest files to return (default 15, max 50).',
          },
        },
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'add_schedule_item',
      description:
        'Add a timetable entry. Recurring: supply days (0=Sunday..6=Saturday, default every day). One-off on a specific date: supply date as YYYY-MM-DD and omit days. Times are local 24-hour HH:MM.',
      parameters: {
        type: 'object',
        properties: {
          title: { type: 'string' },
          time: { type: 'string', description: 'Start time as HH:MM (24-hour).' },
          days: { type: 'array', items: { type: 'number' }, description: 'Weekdays 0=Sun..6=Sat for recurring entries.' },
          date: { type: 'string', description: 'One-off date as YYYY-MM-DD (instead of days).' },
          duration_min: { type: 'number', description: 'Length in minutes (default 30).' },
          notes: { type: 'string' },
        },
        required: ['title', 'time'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'list_schedule_items',
      description: "List the user's timetable entries, or just today's agenda when today_only is set.",
      parameters: {
        type: 'object',
        properties: {
          today_only: { type: 'boolean' },
        },
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'remove_schedule_item',
      description: 'Remove a timetable entry by its id.',
      parameters: {
        type: 'object',
        properties: {
          id: { type: 'string' },
        },
        required: ['id'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'search_web',
      description: 'Search the live public web for up-to-date facts, docs, packages, and links without an API key.',
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string', description: 'Search query string.' },
          max_results: { type: 'number', description: 'Max results to return (1-10, default 6).' },
        },
        required: ['query'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'spotlight_search',
      description: 'Find files anywhere on this Mac instantly using macOS Spotlight (mdfind).',
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string', description: 'Filename, keyword, or mdfind query.' },
          folder: { type: 'string', description: 'Optional folder path scope (supports ~).' },
          limit: { type: 'number', description: 'Max file paths (default 20, max 50).' },
        },
        required: ['query'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'take_screenshot',
      description: 'Capture a silent screenshot of this Mac display and attach the image for visual inspection.',
      parameters: {
        type: 'object',
        properties: {
          mode: { type: 'string', enum: ['screen', 'main'], description: 'All displays or main display.' },
          max_edge: { type: 'number', description: 'Max pixel edge after scaling (default 1280).' },
        },
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'manage_notes',
      description: 'List, search, read, or create notes in Apple Notes. Creating a note requires approval in Ask mode.',
      parameters: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['list', 'search', 'read', 'create'], description: 'Notes action.' },
          title: { type: 'string', description: 'Note title for read or create.' },
          body: { type: 'string', description: 'Note body text for create.' },
          query: { type: 'string', description: 'Search keyword for search.' },
          limit: { type: 'number', description: 'Max notes for list/search (default 10).' },
        },
        required: ['action'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'git_op',
      description: 'Perform Git operations (status, diff, log, commit, branch).',
      parameters: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['status', 'diff', 'log', 'commit', 'branch'] },
          directory: { type: 'string', description: 'Repo path (default current).' },
          message: { type: 'string', description: 'Commit message.' },
          branch: { type: 'string', description: 'Branch name for checkout -b.' },
          count: { type: 'number', description: 'Log count (default 20).' },
        },
        required: ['action'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'sqlite_query',
      description: 'Inspect or query a local SQLite database file.',
      parameters: {
        type: 'object',
        properties: {
          db_path: { type: 'string' },
          query: { type: 'string' },
        },
        required: ['db_path', 'query'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'docker_op',
      description: 'Monitor Docker containers (ps, logs, stats).',
      parameters: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['ps', 'logs', 'stats'] },
          container_id: { type: 'string' },
          lines: { type: 'number', description: 'Tail lines for logs.' },
        },
        required: ['action'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'delegate_task',
      description: 'Delegate a sub-task to a fresh agent instance for parallel processing.',
      parameters: {
        type: 'object',
        properties: {
          task: { type: 'string', description: 'The task for the sub-agent.' },
          mode: { type: 'string', enum: ['auto', 'engineer', 'researcher', 'writer', 'macops'] },
          provider: { type: 'string' },
          model: { type: 'string' },
          cwd: { type: 'string' },
        },
        required: ['task'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'verify_task',
      description:
        'Verify a proposed answer with 2-3 independent sub-agents running in parallel, and get one cross-checked verdict (CONFIRMED / REFUTED / DISPUTED / UNCERTAIN). Use after delegate_task or a complex answer you want double-checked. Repeat checks of the same task in one session also report the earlier verdicts for that task.',
      parameters: {
        type: 'object',
        properties: {
          task: { type: 'string', description: 'The question or task the answer should satisfy.' },
          answer: { type: 'string', description: 'The proposed answer to verify.' },
          verifiers: { type: 'number', description: 'How many independent verifiers to run in parallel (2-3, default 2).' },
          provider: { type: 'string' },
          model: { type: 'string' },
          cwd: { type: 'string' },
        },
        required: ['task', 'answer'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'swarm_tasks',
      description:
        'Run 2-4 independent sub-tasks in parallel across fresh sub-agents and return a combined Markdown report (max 2 concurrent on local Ollama to protect RAM, 4 on cloud providers).',
      parameters: {
        type: 'object',
        properties: {
          tasks: {
            type: 'array',
            description: '2-4 independent sub-tasks (strings or {task, role, mode} objects).',
            items: {
              oneOf: [
                { type: 'string' },
                {
                  type: 'object',
                  properties: {
                    task: { type: 'string' },
                    role: { type: 'string' },
                    mode: { type: 'string', enum: ['auto', 'engineer', 'researcher', 'writer', 'macops'] },
                  },
                  required: ['task'],
                },
              ],
            },
          },
          provider: { type: 'string' },
          model: { type: 'string' },
          cwd: { type: 'string' },
        },
        required: ['tasks'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'open_url',
      description: 'Open an http or https URL in the default macOS web browser.',
      parameters: {
        type: 'object',
        properties: {
          url: { type: 'string', description: 'Valid http:// or https:// URL.' },
        },
        required: ['url'],
      },
    },
  },
];

const ALWAYS_READONLY_TOOLS = new Set([
  'list_dir',
  'read_file',
  'read_document',
  'large_files',
  'search_files',
  'spotlight_search',
  'inspect_media',
  'search_web',
  'fetch_url',
  'calculate',
  'update_plan',
  'paste_from_clipboard',
  'list_skills',
  'read_skill',
  'list_knowledge',
  'search_knowledge',
  'read_knowledge',
  'system_stats',
  'network_usage',
  'speed_test',
  'world_news',
  'read_email',
  'daily_briefing',
  'list_schedule_items',
]);

// Non-destructive macOS actions: frictionless in interactive use, but a scheduled
// background job must not silently poke at the live desktop (clipboards, banners, apps).
const HARMLESS_ACTION_TOOLS = new Set([
  'copy_to_clipboard',
  'show_notification',
  'open_app',
  'open_url',
  'take_screenshot',
  'set_reminder',
]);

/** The paths whose contents a file tool would read or change. */
function openedPaths(name, args, moves) {
  switch (name) {
    case 'read_file':
    case 'read_document':
    case 'write_file':
    case 'edit_file':
      return [args.path];
    case 'search_files':
      return [args.root];
    case 'sqlite_query':
      return [args.db_path];
    case 'move_file':
      return moves.flatMap(({ source, destination }) => [source, destination]);
    case 'download_media':
      return [args.output_dir];
    case 'git_op':
      return [args.directory];
    default:
      return [];
  }
}

/** The paths a tool would create or change. */
function writtenPaths(name, args, moves) {
  if (name === 'write_file' || name === 'edit_file') return [args.path];
  if (name === 'move_file') return moves.map(({ destination }) => destination);
  return name === 'download_media' ? [args.output_dir] : [];
}

/**
 * The moves a call plans, plus each path as it is now when it goes through something an
 * earlier move in the same call puts in place, such as a folder holding a link.
 */
function movesToCheck(args, cwd) {
  const moves = planMoves(args, cwd);
  const asItIsNow = (target, index) => {
    const earlier = moves.slice(0, index).findLast(({ destination }) => target.startsWith(destination + path.sep));
    return earlier ? asItIsNow(earlier.source + target.slice(earlier.destination.length), index - 1) : target;
  };
  return moves.flatMap((move, i) => [
    move,
    { source: asItIsNow(move.source, i), destination: asItIsNow(move.destination, i) },
  ]);
}

function describeUndo({ count }) {
  const what = count == null ? 'the last move, every file in it' : `${Math.max(1, Math.floor(count) || 1)} recent file move(s)`;
  return `Undo ${what}, restoring files to their original paths.`;
}

/** Keys, passwords and files that run by themselves: ask even in Auto mode, and refuse when nobody is there to answer. */
function gateSensitive(reason, preview, isHeadless) {
  return isHeadless
    ? { decision: 'block', reason: `${reason} A scheduled run cannot ask, so it is not allowed.` }
    : { decision: 'ask', reason, ...(preview ? { preview } : {}) };
}

/**
 * Evaluate whether a tool call should auto-run, pause for approval, or be blocked.
 */
export function evaluateToolSafety({ name: rawName, args: rawArgs = {} }, context = {}) {
  const normalized = normalizeToolCall({ name: rawName, arguments: rawArgs });
  const name = normalized.name;
  const args = normalized.arguments;

  const {
    safetyMode = 'ask',
    isHeadless = false,
    allowAutoRun = false,
    skillsDir = getRuntimePaths().skillsDir,
    knowledgeDir = getRuntimePaths().knowledgeDir,
    allowedReadCommands = [],
  } = context;
  const cwd = context.cwd || os.homedir();
  const dataDir = path.dirname(skillsDir);

  const moves = name === 'move_file' ? movesToCheck(args, cwd) : [];
  const files = openedPaths(name, args, moves).filter(Boolean);
  if (files.length > 0) {
    const matcher = privatePathMatcher({ cwd, dataDir });
    const resolved = files.map((file) => expandUserPath(String(file), cwd));
    if (resolved.some((file) => matcher(file) === 'settings')) {
      return { decision: 'block', reason: SETTINGS_BLOCK_REASON };
    }
    const secret = resolved.find((file) => matcher(file) === 'private');
    if (secret) return gateSensitive(`This opens a file that can hold keys or passwords: ${secret}.`, '', isHeadless);
  }
  const startup = writtenPaths(name, args, moves)
    .filter(Boolean)
    .map((file) => expandUserPath(String(file), cwd))
    .find(runsLater);
  if (startup) return gateSensitive(`This changes something that runs on its own later, without asking: ${startup}.`, '', isHeadless);

  if (ALWAYS_READONLY_TOOLS.has(name)) {
    return { decision: 'allow' };
  }

  // Managed app state (skills, knowledge, timetable): reversible and surfaced in the UI. An
  // unattended audit leaves it alone, or a page it reads could plant lasting instructions.
  if (
    name === 'save_skill' ||
    name === 'save_knowledge' ||
    name === 'self_improve' ||
    name === 'add_schedule_item' ||
    name === 'remove_schedule_item'
  ) {
    return isHeadless && !allowAutoRun
      ? { decision: 'block', reason: 'Scheduled audit mode does not allow changing skills, knowledge or the timetable.' }
      : { decision: 'allow' };
  }

  if (name === 'docker_op' && ['ps', 'logs', 'stats'].includes(args.action || 'ps')) {
    return { decision: 'allow' };
  }

  if (name === 'git_op') {
    const action = args.action || 'status';
    const reads = ['status', 'diff', 'log'].includes(action) || (action === 'branch' && !args.branch);
    if (reads && !gitRepoRunsPrograms(expandUserPath(String(args.directory || '.'), cwd))) {
      return { decision: 'allow' };
    }
  }

  if (name === 'sqlite_query') {
    const database = expandUserPath(String(args.db_path || ''), cwd);
    if (isLibraryPath(database)) {
      const reason = `This database can hold messages, browsing history or sign-in cookies: ${database}.`;
      return gateSensitive(reason, String(args.query || ''), isHeadless);
    }
    if (isReadOnlyQuery(args.query)) return { decision: 'allow' };
    // Dot-commands can run programs and write any file, so this asks in Auto mode too.
    return gateSensitive('This query can change the database or other files.', String(args.query || ''), isHeadless);
  }

  // A sub-agent on another service sends it the user's work, whatever the mode.
  const externalProvider =
    name === 'delegate_task' || name === 'verify_task' || name === 'swarm_tasks'
      ? [
          args.provider,
          ...(name === 'swarm_tasks' && Array.isArray(args.tasks)
            ? args.tasks.map((t) => (t && typeof t === 'object' ? t.provider : undefined))
            : []),
        ].find((p) => p && p !== context.provider)
      : undefined;
  if (externalProvider) {
    return gateSensitive(`This sends the task to another service: ${externalProvider}.`, '', isHeadless);
  }

  // Checking an answer only reads.
  if (name === 'verify_task' && !isHeadless) {
    return { decision: 'allow' };
  }

  if (name === 'run_command') {
    const classification = classifyCommand(args.command, allowedReadCommands, {
      cwd: args.cwd ? expandUserPath(String(args.cwd), cwd) : cwd,
      dataDir,
    });
    if (classification.level === 'catastrophic' || classification.level === 'blocked') {
      return { decision: 'block', reason: classification.reason };
    }
    if (classification.level === 'private' || classification.level === 'unclear') {
      return gateSensitive(classification.reason, String(args.command || ''), isHeadless);
    }
    if (classification.level === 'readonly') {
      return { decision: 'allow' };
    }
    if (isHeadless) {
      return allowAutoRun
        ? { decision: 'allow' }
        : { decision: 'block', reason: 'Scheduled audit mode does not allow mutating shell commands.' };
    }
    return safetyMode === 'auto'
      ? { decision: 'allow' }
      : { decision: 'ask', reason: classification.reason, preview: String(args.command || '') };
  }

  if (name === 'run_applescript') {
    // AppleScript can drive arbitrary macOS apps and system state: always treat as mutating.
    if (isHeadless) {
      return allowAutoRun
        ? { decision: 'allow' }
        : { decision: 'block', reason: 'Scheduled audit mode does not allow AppleScript automation.' };
    }
    return safetyMode === 'auto'
      ? { decision: 'allow' }
      : { decision: 'ask', reason: 'Run AppleScript automation (can modify apps and files).', preview: String(args.script || '') };
  }

  if (name === 'run_shortcut') {
    // A Shortcut is opaque automation that can do anything: treat as mutating.
    if (isHeadless) {
      return allowAutoRun
        ? { decision: 'allow' }
        : { decision: 'block', reason: 'Scheduled audit mode does not allow running Shortcuts.' };
    }
    return safetyMode === 'auto'
      ? { decision: 'allow' }
      : { decision: 'ask', reason: 'Run macOS Shortcut (can perform arbitrary actions).', preview: `shortcuts run ${String(args.name || '')}` };
  }

  if (HARMLESS_ACTION_TOOLS.has(name)) {
    if (isHeadless) {
      return allowAutoRun
        ? { decision: 'allow' }
        : { decision: 'block', reason: 'Scheduled audit mode does not allow this macOS action.' };
    }
    return { decision: 'allow' };
  }

  if (name === 'manage_notes') {
    const act = String(args.action || 'list').toLowerCase().trim();
    if (act === 'list' || act === 'search' || act === 'read') {
      return { decision: 'allow' };
    }
    if (isHeadless) {
      return allowAutoRun
        ? { decision: 'allow' }
        : { decision: 'block', reason: 'Scheduled audit mode does not allow creating Apple Notes.' };
    }
    return safetyMode === 'auto'
      ? { decision: 'allow' }
      : { decision: 'ask', reason: `Create Apple Note: "${String(args.title || 'Untitled').slice(0, 80)}"`, preview: String(args.body || '').slice(0, 400) };
  }

  if (name === 'write_file' || name === 'edit_file') {
    const target = expandUserPath(args.path || '', cwd);
    const fileInfo = classifyFileWrite(target, skillsDir, knowledgeDir);
    if (fileInfo.autoAllowInAskMode && !isHeadless) {
      return { decision: 'allow' };
    }
    if (isHeadless) {
      return allowAutoRun
        ? { decision: 'allow' }
        : { decision: 'block', reason: 'Scheduled audit mode does not allow modifying files.' };
    }
    return safetyMode === 'auto'
      ? { decision: 'allow' }
      : { decision: 'ask', reason: `Modify file: ${target}` };
  }

  if (name === 'move_file') {
    // A move touches both paths: frictionless only when every source and destination is app-managed.
    const pairs = planMoves(args, cwd);
    const allManaged = pairs.every(({ source, destination }) => {
      const sourceInfo = classifyFileWrite(source, skillsDir, knowledgeDir);
      const destInfo = classifyFileWrite(destination, skillsDir, knowledgeDir);
      return sourceInfo.autoAllowInAskMode && destInfo.autoAllowInAskMode;
    });
    if (allManaged && !isHeadless) {
      return { decision: 'allow' };
    }
    if (isHeadless) {
      return allowAutoRun
        ? { decision: 'allow' }
        : { decision: 'block', reason: 'Scheduled audit mode does not allow moving files.' };
    }
    if (safetyMode === 'auto') {
      return { decision: 'allow' };
    }
    const shown = pairs
      .slice(0, 5)
      .map(({ source, destination }) => `${source} -> ${destination}`);
    const suffix = pairs.length > shown.length ? ` (+${pairs.length - shown.length} more)` : '';
    return {
      decision: 'ask',
      reason: pairs.length === 1 ? `Move file: ${shown[0]}` : `Move ${pairs.length} files: ${shown.join('; ')}${suffix}`,
    };
  }

  if (name === 'undo_file_moves') {
    // Reversing moves restores external files: frictionless only in Auto mode.
    if (isHeadless) {
      return allowAutoRun
        ? { decision: 'allow' }
        : { decision: 'block', reason: 'Scheduled audit mode does not allow moving external files.' };
    }
    return safetyMode === 'auto'
      ? { decision: 'allow' }
      : {
          decision: 'ask',
          reason: describeUndo(args),
        };
  }

  if (isHeadless) {
    return allowAutoRun
      ? { decision: 'allow' }
      : { decision: 'block', reason: `Scheduled audit mode does not allow ${name}.` };
  }
  return safetyMode === 'auto' ? { decision: 'allow' } : { decision: 'ask', reason: `Tool "${name}" requires approval.` };
}

/** Describe what an approved call would do. `cwd` is the session's working folder. */
export async function generateToolPreview({ name: rawName, args: rawArgs = {} }, context = {}) {
  const cwd = context.cwd || os.homedir();
  const normalized = normalizeToolCall({ name: rawName, arguments: rawArgs });
  const name = normalized.name;
  const args = normalized.arguments;

  if (name === 'run_command') return String(args.command || '');
  if (name === 'move_file') {
    return planMoves(args, cwd)
      .map(({ source, destination, overwrite }) => `Move ${source} -> ${destination}${overwrite ? ' (replacing what is there)' : ''}`)
      .join('\n');
  }
  if (name === 'undo_file_moves') {
    return describeUndo(args);
  }
  if (name === 'run_applescript') return String(args.script || '');
  if (name === 'run_shortcut') return `shortcuts run ${String(args.name || '')}`;
  if (name === 'open_url') return String(args.url || '');
  if (name === 'manage_notes') return `Apple Note "${String(args.title || '')}"\n\n${String(args.body || '').slice(0, 500)}`;
  if (name === 'swarm_tasks') {
    const list = Array.isArray(args.tasks) ? args.tasks.slice(0, 4) : [];
    return list
      .map((item, idx) => {
        if (typeof item === 'string') return `${idx + 1}. [Agent ${idx + 1}] ${item}`;
        const role = item?.role || `Agent ${idx + 1}`;
        return `${idx + 1}. [${role}] ${item?.task || ''}`;
      })
      .join('\n');
  }
  if (name === 'write_file') {
    const resolved = expandUserPath(args.path || '', cwd);
    let oldContent = '';
    try {
      oldContent = await fs.readFile(resolved, 'utf8');
    } catch {
      oldContent = '';
    }
    return buildCompactDiff(oldContent, fileText(args.content), resolved);
  }
  if (name === 'edit_file') {
    const resolved = expandUserPath(args.path || '', cwd);
    try {
      const plan = planEdit(await fs.readFile(resolved), args, resolved);
      return plan.error || buildCompactDiff(plan.original, plan.updated, resolved);
    } catch {
      return `Edit ${resolved}`;
    }
  }
  return JSON.stringify(args, null, 2);
}

// How much of a page fetch_url reads, and how much text it passes on.
const MAX_PAGE_BYTES = 2 * 1024 * 1024;
const MAX_PAGE_TEXT = 12000;

const FS_ERROR_PHRASES = {
  ENOENT: 'File or folder not found',
  EISDIR: 'That path is a folder, not a file',
  ENOTDIR: 'That path is not a folder',
  EACCES: 'Permission denied',
  EPERM: 'Permission denied',
  ENOSPC: 'Disk is full',
  EEXIST: 'Already exists',
  ELOOP: 'Too many symbolic links',
  EMFILE: 'Too many open files',
};

function friendlyToolError(err) {
  const phrase = err?.code ? FS_ERROR_PHRASES[err.code] : null;
  const detail = err?.message || String(err);
  return phrase ? `${phrase} \u2014 ${detail}` : detail;
}

/**
 * Give every result the `output` text the model and the UI read. Some tools answer with
 * named fields or an `error` instead; those fields stay as they are.
 */
function withOutput(result) {
  if (!result || typeof result.output === 'string') return result;
  const { ok, error, ...fields } = result;
  const output =
    error ||
    Object.entries(fields)
      .map(([key, value]) => {
        const text = (typeof value === 'string' ? value : JSON.stringify(value) ?? '').trimEnd() || '(none)';
        return text.includes('\n') ? `${key}:\n${text}` : `${key}: ${text}`;
      })
      .join('\n') ||
    (ok ? 'Done.' : 'The tool failed without saying why.');
  return { ...result, output };
}

export async function executeToolCall(call, context = {}) {
  return withOutput(await runTool(call, context));
}

async function runTool({ name: rawName, args: rawArgs = {} }, context) {
  const normalized = normalizeToolCall({ name: rawName, arguments: rawArgs });
  const name = normalized.name;
  const args = normalized.arguments;
  const paths = context.paths || getRuntimePaths();
  const cwd = context.cwd || os.homedir();

  try {
    switch (name) {
      case 'list_dir':
        return await listDir(args, { cwd });
      case 'read_file':
        return await readFileTool(args, { cwd });
      case 'read_document':
        return await readDocumentTool(args, { cwd });
      case 'write_file': {
        const result = await writeFileTool(args, { cwd });
        if (result.ok) {
          invalidateSkillsCache(paths.skillsDir);
          invalidateKnowledgeCache(paths.knowledgeDir);
        }
        return result;
      }
      case 'edit_file': {
        const result = await editFileTool(args, { cwd });
        if (result.ok) {
          invalidateSkillsCache(paths.skillsDir);
          invalidateKnowledgeCache(paths.knowledgeDir);
        }
        return result;
      }
      case 'move_file': {
        const result = await moveFileTool(args, { cwd, keepReplaced: (file) => keepReplacedFile(paths, file) });
        const movedList =
          result.moved || (result.ok ? [result] : []);
        // One opId per move_file call so a batch of moves undoes as a single unit.
        const moveOpId = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
        await recordFileMoves(paths, movedList.map((m) => ({ ...m, opId: moveOpId })));
        if (movedList.length > 0) {
          invalidateSkillsCache(paths.skillsDir);
          invalidateKnowledgeCache(paths.knowledgeDir);
        }
        return result;
      }
      case 'undo_file_moves': {
        const { undone, skipped } = await undoFileMoves(paths, args.count);
        invalidateSkillsCache(paths.skillsDir);
        invalidateKnowledgeCache(paths.knowledgeDir);
        const lines = [];
        if (undone.length === 0 && skipped.length === 0) {
          lines.push('No file moves to undo.');
        } else {
          lines.push(`Undid ${undone.length} move${undone.length === 1 ? '' : 's'}.`);
          for (const u of undone) lines.push(`  restored ${u.from} <- ${u.to}${u.note ? ` (${u.note})` : ''}`);
          for (const s of skipped) lines.push(`  skipped ${s.to}: ${s.reason}`);
        }
        return { ok: true, output: lines.join('\n') };
      }
      case 'search_files':
        return await searchFilesTool(args, {
          cwd,
          privateKind: privatePathMatcher({ dataDir: paths.root }),
        });
      case 'run_command': {
        const result = await runCommandTool({
          ...args,
          cwd: args.cwd ? expandUserPath(String(args.cwd), cwd) : cwd,
          onStdout: context.onStdout,
          onStderr: context.onStderr,
          abortSignal: context.abortSignal,
        });
        // Shell recipes and inline scripts can edit managed skills/knowledge files directly.
        invalidateSkillsCache(paths.skillsDir);
        invalidateKnowledgeCache(paths.knowledgeDir);
        return result;
      }
      case 'run_applescript':
        return await runAppleScriptTool(args, { abortSignal: context.abortSignal });
      case 'calculate':
        return calculateTool(args);
      case 'update_plan':
        return updatePlanTool(args, { onEvent: context.onEvent });
      case 'copy_to_clipboard':
        return await copyToClipboardTool(args);
      case 'paste_from_clipboard':
        return await pasteFromClipboardTool();
      case 'show_notification':
        return await showNotificationTool(args);
      case 'open_app':
        return await openAppTool(args);
      case 'run_shortcut':
        return await runShortcutTool(args);
      case 'set_reminder':
        return await setReminderTool(args, { paths });
      case 'spotlight_search':
        return await spotlightSearchTool(args, { cwd });
      case 'take_screenshot':
        return await takeScreenshotTool(args);
      case 'manage_notes':
        return await manageNotesTool(args);
      case 'open_url':
        return await openUrlTool(args);
      case 'git_op':
        return await gitTool(args, { cwd });
      case 'sqlite_query':
        return await sqliteTool(args, { cwd });
      case 'docker_op':
        return await dockerTool(args);
      case 'delegate_task':
        return await delegateTaskTool(args, context);
      case 'verify_task':
        return await verifyTaskTool(args, context);
      case 'swarm_tasks':
        return await swarmTasksTool(args, context);
      case 'search_web':
        return await searchWebTool(args, { fetchFn: context.fetchFn || globalThis.fetch });
      case 'inspect_media':
        return await inspectMediaTool(args, { cwd });
      case 'download_media': {
        // yt-dlp does its own fetching, so the address is checked before it starts.
        const url = assertPublicHttpUrl(args.url);
        await assertHostResolvesPublic(url.hostname, { lookup: context.lookup });
        return await downloadMediaTool(args, { cwd });
      }
      case 'system_stats': {
        const metrics = await collectSystemMetrics();
        if (args.include_processes === false) metrics.processes = [];
        return { ok: true, output: summarizeSystemMetrics(metrics) };
      }
      case 'large_files': {
        // Lazy-loaded: actions.mjs imports executeToolCall from this module, so a
        // static import would close a cycle. Deferring keeps the module graph acyclic.
        const { largeFilesTool } = await import('../actions.mjs');
        return await largeFilesTool(args);
      }
      case 'network_usage': {
        const { networkUsageReport } = await import('../network-monitor.mjs');
        return { ok: true, output: await networkUsageReport({ include_apps: args.include_apps, limit: args.limit }) };
      }
      case 'speed_test': {
        const { speedTestReport } = await import('../network-monitor.mjs');
        return { ok: true, output: await speedTestReport({ seconds: args.seconds }) };
      }
      case 'world_news': {
        const { worldNewsReport } = await import('../daily-briefing.mjs');
        return { ok: true, output: await worldNewsReport({ count: args.count }) };
      }
      case 'read_email': {
        const { emailSummary } = await import('../daily-briefing.mjs');
        const email = await emailSummary({ limit: args.limit });
        if (!email.ok) return { ok: false, output: email.error };
        return {
          ok: true,
          output: email.count
            ? email.messages.map((m) => `${m.sender} — ${m.subject}`).join('\n')
            : 'No new messages today.',
        };
      }
      case 'daily_briefing': {
        const { dailyBriefingReport } = await import('../daily-briefing.mjs');
        return { ok: true, output: await dailyBriefingReport({ count: args.count }) };
      }
      case 'add_schedule_item': {
        const result = await upsertScheduleEntry(
          {
            title: args.title,
            time: args.time,
            days: args.days,
            date: args.date,
            durationMin: args.duration_min,
            notes: args.notes,
          },
          paths
        );
        return result.ok
          ? { ok: true, output: `Added "${result.entry.title}" at ${result.entry.time} (id ${result.entry.id}).` }
          : { ok: false, output: result.error };
      }
      case 'list_schedule_items': {
        const entries = await loadSchedule(paths);
        const rows = args.today_only ? entriesForDate(entries) : entries;
        if (rows.length === 0) {
          return { ok: true, output: args.today_only ? 'Nothing scheduled today.' : 'The timetable is empty.' };
        }
        return {
          ok: true,
          output: rows
            .map(
              (e) =>
                `- ${e.time} ${e.title} (${e.durationMin} min, ${e.date ? `on ${e.date}` : `days [${e.days.join(',')}]`}, id ${e.id})` +
                (e.notes ? ` — ${e.notes}` : '')
            )
            .join('\n'),
        };
      }
      case 'remove_schedule_item': {
        const result = await deleteScheduleEntry(args.id, paths, args.title);
        return result.ok
          ? { ok: true, output: `Removed schedule entry ${result.deleted}.` }
          : { ok: false, output: result.error };
      }
      case 'list_skills': {
        const skills = await listSkills(paths);
        return {
          ok: true,
          output: skills.map((s) => `- ${s.slug}: ${s.description}`).join('\n') || '(no skills)',
        };
      }
      case 'read_skill': {
        const skill = await readSkill(args.name, paths);
        return skill
          ? { ok: true, output: skill.raw }
          : { ok: false, output: `Skill "${args.name}" not found.` };
      }
      case 'save_skill': {
        const saved = await saveSkill(
          {
            ...args,
            extraFiles: args.extra_files || args.extraFiles,
          },
          paths
        );
        return { ok: true, output: `Saved skill "${saved.slug}" to ${saved.path}` };
      }
      case 'self_improve': {
        const mistake = String(args.mistake || '').trim();
        const fix = String(args.fix || '').trim();
        if (!mistake || !fix) {
          return { ok: false, output: 'Both "mistake" and "fix" are required for self_improve.' };
        }
        const rule = redactSecrets(`**Avoid**: ${mistake} -> **Fix**: ${fix}`).replace(/\s+/g, ' ');
        await addLearnedRules([rule], paths);
        let skillMsg = '';
        if (args.skill_name && args.skill_content) {
          const slug = String(args.skill_name)
            .toLowerCase()
            .replace(/[^a-z0-9-]+/g, '-')
            .replace(/^-|-$/g, '');
          const savedSkill = await saveSkill(
            {
              name: slug,
              description: `Self-programmed workflow for: ${fix.slice(0, 100)}`,
              triggers: ['self-improved', slug],
              content: String(args.skill_content),
              extraFiles: args.helper_scripts,
            },
            paths
          );
          skillMsg = ` Also programmed reusable skill "${savedSkill.slug}".`;
        }
        return {
          ok: true,
          output: `Recorded mistake-prevention rule into ${LEARNED_FIXES_DOC}.${skillMsg}`,
        };
      }
      case 'fetch_url': {
        const res = await safePublicFetch(String(args.url || ''), {
          fetchFn: context.fetchFn || globalThis.fetch,
          lookup: context.lookup,
          timeoutMs: 12000,
        });
        if (!res.ok) {
          return { ok: false, output: `HTTP ${res.status} fetching ${args.url}` };
        }
        // Capped so a model-reachable URL cannot stream an unbounded body into memory
        // just to have all but 12 KB of it discarded.
        const raw = await readCappedText(res, MAX_PAGE_BYTES, 'Page', { truncate: true });
        const text = pageText(raw)
          .replace(/[ \t]+/g, ' ')
          .replace(/\n{3,}/g, '\n\n')
          .trim();
        const isCut = text.length > MAX_PAGE_TEXT || Buffer.byteLength(raw) > MAX_PAGE_BYTES - 4;
        const note = isCut ? '\n\n(This is only the start of the page. The rest was left out.)' : '';
        return { ok: true, output: `${text.slice(0, MAX_PAGE_TEXT) || '(empty response)'}${note}` };
      }
      case 'list_knowledge': {
        const docs = await listKnowledge(paths);
        return {
          ok: true,
          output: docs.map((d) => `- ${d.name}: ${d.title} (${d.sizeBytes} bytes)`).join('\n') || '(no knowledge docs)',
        };
      }
      case 'search_knowledge': {
        const hits = await searchKnowledge(args.query, paths);
        return {
          ok: true,
          output:
            hits.map((h) => `[${h.name}] ${h.title} (score ${h.score})\n  ${h.snippet}`).join('\n\n') ||
            `No knowledge matches for "${args.query}"`,
        };
      }
      case 'read_knowledge': {
        const doc = await readKnowledge(args.name, paths);
        return doc
          ? { ok: true, output: `# ${doc.title}\n\n${doc.content}` }
          : { ok: false, output: `Knowledge doc "${args.name}" not found.` };
      }
      case 'save_knowledge': {
        if (isMemoryName(args.name)) {
          const { added, removed, tooMany } = await updateMemory(args, paths);
          if (tooMany) {
            return { ok: false, output: `"${args.remove}" matches ${tooMany} saved lines. Use more words from the one line to remove.` };
          }
          if (!added.length && !removed.length) {
            return args.remove
              ? { ok: false, output: `Nothing in memory matches "${args.remove}".` }
              : { ok: true, output: 'Already remembered; nothing to add.' };
          }
          const parts = [
            added.length ? `Remembered: ${added.join('; ')}` : '',
            removed.length ? `Forgot: ${removed.join('; ')}` : '',
          ];
          return { ok: true, output: parts.filter(Boolean).join('\n') };
        }
        const saved = await saveKnowledge(args, paths);
        return { ok: true, output: `Saved knowledge doc "${saved.name}" to ${saved.path}` };
      }
      default:
        return { ok: false, output: `Unknown tool: ${name}` };
    }
  } catch (err) {
    return { ok: false, output: `Tool "${name}" failed: ${friendlyToolError(err)}` };
  }
}
