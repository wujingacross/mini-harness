import { promises as fs } from 'node:fs'
import { dirname, isAbsolute, join } from 'node:path'
import type { Context } from 'cordis'
import { FsError, type FileSystem } from '../fs/index.js'
import type { ToolDefinition } from './index.js'

export interface FileToolsConfig {
  workspaceDir?: string
  maxReadLines?: number
}

function resolvePath(filePath: string, workspaceDir: string): string {
  if (isAbsolute(filePath)) {
    return filePath
  }
  return join(workspaceDir, filePath)
}

/**
 * 产生统一格式的简易 Diff 预览 (Unified Diff Preview)
 */
function generateDiffPreview(oldContent: string, newContent: string): string {
  const oldLines = oldContent.split('\n')
  const newLines = newContent.split('\n')
  const diffLines: string[] = []

  let i = 0
  let j = 0
  while (i < oldLines.length || j < newLines.length) {
    if (i < oldLines.length && j < newLines.length && oldLines[i] === newLines[j]) {
      i++
      j++
    } else {
      if (i < oldLines.length) {
        diffLines.push(`- ${oldLines[i]}`)
        i++
      }
      if (j < newLines.length) {
        diffLines.push(`+ ${newLines[j]}`)
        j++
      }
    }
  }

  return diffLines.slice(0, 30).join('\n') + (diffLines.length > 30 ? '\n... (more diff lines)' : '')
}

/**
 * 创建专业代码与文件读写工具族：
 * 1. view_file: 按行号切片查看文件，支持起止行范围与大文件安全截断；
 * 2. write_to_file: 全量写入或新建文件（自动递归创建父目录）；
 * 3. replace_file_content (str_replace_editor): 基于唯一子串精准局部替换，自带唯一性检查与 Diff 预览。
 */
export function createFileTools(ctx: Context, config: FileToolsConfig = {}): ToolDefinition[] {
  const defaultWorkspace = config.workspaceDir || process.cwd()
  const maxReadLines = config.maxReadLines || 800

  // ==========================================
  // Tool 1: view_file
  // ==========================================
  const viewFileTool: ToolDefinition<{
    path: string
    startLine?: number
    endLine?: number
  }> = {
    name: 'view_file',
    isConcurrencySafe: () => true,
    description: `View the contents of a file from the workspace with line numbers.
Supports line slicing via startLine and endLine (1-indexed, inclusive).`,
    parameters: {
      type: 'object',
      properties: {
        path: {
          type: 'string',
          description: 'The path of the file to view (relative to workspace or absolute).',
        },
        startLine: {
          type: 'number',
          description: 'Optional 1-indexed start line number to view (inclusive).',
        },
        endLine: {
          type: 'number',
          description: 'Optional 1-indexed end line number to view (inclusive).',
        },
      },
      required: ['path'],
    },
    async execute(args, exec) {
      const cwd = exec?.session?.header?.cwd || defaultWorkspace
      const fsService = ctx.get('fs') as FileSystem | undefined
      let raw: string

      if (fsService) {
        const target = await fsService.resolve(args.path, cwd)
        const info = await fsService.stat(target, exec?.signal)
        if (!info) {
          ctx.emit('fs/observed', target, { kind: 'absent' }, exec)
          return `[Error] Failed to read file "${args.path}": File does not exist`
        }
        if (info.type !== 'file') {
          return `[Error] Failed to read file "${args.path}": Target is not a regular file`
        }
        try {
          const read = await fsService.readText(target, exec?.signal)
          raw = read.text
          ctx.emit('fs/observed', target, { kind: 'present', version: read.info.version }, exec)
        } catch (err: any) {
          return `[Error] Failed to read file "${args.path}": ${err.message || String(err)}`
        }
      } else {
        const fullPath = resolvePath(args.path, cwd)
        try {
          raw = await fs.readFile(fullPath, 'utf-8')
        } catch (err: any) {
          return `[Error] Failed to read file "${args.path}": ${err.message || String(err)}`
        }
      }

      const allLines = raw.split('\n')
      const totalLines = allLines.length

      const start = Math.max(1, args.startLine ?? 1)
      const end = Math.min(totalLines, args.endLine ?? Math.min(totalLines, start + maxReadLines - 1))

      if (start > totalLines) {
        return `[Notice] File "${args.path}" only has ${totalLines} lines (startLine ${start} is out of range).`
      }

      const slicedLines: string[] = []
      for (let lineNum = start; lineNum <= end; lineNum++) {
        slicedLines.push(`${lineNum}: ${allLines[lineNum - 1]}`)
      }

      let header = `File: ${args.path} (Lines ${start}-${end} of ${totalLines})\n`
      header += `--------------------------------------------------\n`

      let footer = ''
      if (end < totalLines && args.endLine === undefined) {
        footer = `\n... [Truncated: Showing first ${maxReadLines} lines. Use startLine=${end + 1} to read more]`
      }

      return header + slicedLines.join('\n') + footer
    },
  }

  // ==========================================
  // Tool 2: write_to_file
  // ==========================================
  const writeToFileTool: ToolDefinition<{
    path: string
    content: string
    overwrite?: boolean
  }> = {
    name: 'write_to_file',
    description: `Create a new file or completely overwrite an existing file with the specified content.
Parent directories are created automatically if they do not exist.`,
    parameters: {
      type: 'object',
      properties: {
        path: {
          type: 'string',
          description: 'The path of the file to write to.',
        },
        content: {
          type: 'string',
          description: 'The text content to write to the file.',
        },
        overwrite: {
          type: 'boolean',
          description: 'Whether to overwrite if the file already exists (default: true).',
        },
      },
      required: ['path', 'content'],
    },
    async execute(args, exec) {
      const cwd = exec?.session?.header?.cwd || defaultWorkspace
      const overwrite = args.overwrite !== false
      const fsService = ctx.get('fs') as FileSystem | undefined

      if (fsService) {
        const target = await fsService.resolve(args.path, cwd)
        if (!overwrite) {
          const existing = await fsService.stat(target, exec?.signal)
          if (existing) {
            return `[Error] File "${args.path}" already exists and overwrite is set to false.`
          }
        }
        const intent = await ctx.waterfall('fs/write-intent', target, exec, () => undefined)
        const outcome = await fsService.writeText(target, args.content, intent, exec?.signal)
        ctx.emit('fs/observed', target, { kind: 'present', version: outcome.version }, exec)
        const lineCount = args.content.split('\n').length
        return `[Success] Wrote ${outcome.bytesWritten} bytes (${lineCount} lines) to ${args.path}`
      }

      const fullPath = resolvePath(args.path, cwd)
      if (!overwrite) {
        try {
          await fs.access(fullPath)
          return `[Error] File "${args.path}" already exists and overwrite is set to false.`
        } catch {
          // file does not exist, proceed
        }
      }

      try {
        await fs.mkdir(dirname(fullPath), { recursive: true })
        await fs.writeFile(fullPath, args.content, 'utf-8')
        const lineCount = args.content.split('\n').length
        return `[Success] Wrote ${args.content.length} bytes (${lineCount} lines) to ${args.path}`
      } catch (err: any) {
        return `[Error] Failed to write file "${args.path}": ${err.message || String(err)}`
      }
    },
  }

  // ==========================================
  // Tool 3: replace_file_content (str_replace_editor)
  // ==========================================
  const replaceFileContentTool: ToolDefinition<{
    path: string
    targetContent: string
    replacementContent: string
    allowMultiple?: boolean
  }> = {
    name: 'replace_file_content',
    description: `Precisely replace an exact target block of code in a file with new replacement content.
The targetContent must uniquely match exactly one location in the file (unless allowMultiple=true).`,
    parameters: {
      type: 'object',
      properties: {
        path: {
          type: 'string',
          description: 'The target file path to modify.',
        },
        targetContent: {
          type: 'string',
          description: 'The exact unique string/lines in the file to be replaced. Include surrounding lines if needed to ensure uniqueness.',
        },
        replacementContent: {
          type: 'string',
          description: 'The replacement string/lines to drop in place of targetContent.',
        },
        allowMultiple: {
          type: 'boolean',
          description: 'If true, replaces all occurrences. If false (default), errors if multiple matches are found.',
        },
      },
      required: ['path', 'targetContent', 'replacementContent'],
    },
    async execute(args, exec) {
      const cwd = exec?.session?.header?.cwd || defaultWorkspace
      const fsService = ctx.get('fs') as FileSystem | undefined

      if (fsService) {
        const target = await fsService.resolve(args.path, cwd)
        try {
          const expected = await ctx.waterfall('fs/edit-intent', target, exec, () => undefined)
          const outcome = await fsService.editText(
            target,
            {
              oldString: args.targetContent,
              newString: args.replacementContent,
              replaceAll: args.allowMultiple,
            },
            expected,
            exec?.signal,
          )
          ctx.emit('fs/observed', target, { kind: 'present', version: outcome.version }, exec)
          const diff = generateDiffPreview(outcome.before, outcome.after)
          return `[Success] Successfully replaced ${outcome.occurrences} occurrence(s) in "${args.path}".\n\n--- Diff Preview ---\n${diff}`
        } catch (err: any) {
          if (err instanceof FsError && (err.code === 'FS_NOT_OBSERVED' || err.code === 'FS_STALE_VERSION')) {
            throw err
          }
          return `[Error] ${err?.message || String(err)}`
        }
      }

      const fullPath = resolvePath(args.path, cwd)
      let original: string
      try {
        original = await fs.readFile(fullPath, 'utf-8')
      } catch (err: any) {
        return `[Error] Failed to read file "${args.path}": ${err.message || String(err)}`
      }

      const { targetContent, replacementContent, allowMultiple } = args

      if (!targetContent) {
        return `[Error] targetContent cannot be empty.`
      }

      const occurrences = original.split(targetContent).length - 1

      if (occurrences === 0) {
        return `[Error] targetContent was not found in "${args.path}". Please use view_file to confirm the exact lines and whitespace.`
      }

      if (occurrences > 1 && !allowMultiple) {
        return `[Error] targetContent matched ${occurrences} occurrences in "${args.path}". Please include more surrounding context lines in targetContent to ensure unique match, or set allowMultiple: true.`
      }

      let updated: string
      if (allowMultiple) {
        updated = original.replaceAll(targetContent, replacementContent)
      } else {
        updated = original.replace(targetContent, replacementContent)
      }

      try {
        await fs.writeFile(fullPath, updated, 'utf-8')
        const diff = generateDiffPreview(original, updated)
        return `[Success] Successfully replaced ${occurrences} occurrence(s) in "${args.path}".\n\n--- Diff Preview ---\n${diff}`
      } catch (err: any) {
        return `[Error] Failed to write updated content to "${args.path}": ${err.message || String(err)}`
      }
    },
  }

  return [viewFileTool, writeToFileTool, replaceFileContentTool]
}
