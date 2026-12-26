// LingXi adaptation of the iMessage channel (Apache-2.0, see LICENSE).
import type { Database } from 'bun:sqlite'

// Limit message IDs, not joined rows. A single message can belong to two
// chats. Ignore dangling joins so they cannot block the next page.
export const pageSize = 64
export const pollSQL = `
  SELECT m.ROWID AS rowid, m.guid, m.text, m.attributedBody, m.date, m.is_from_me,
         m.cache_has_attachments, m.service, h.id AS handle_id, c.guid AS chat_guid, c.style AS chat_style
  FROM message m
  JOIN chat_message_join cmj ON cmj.message_id = m.ROWID
  JOIN chat c ON c.ROWID = cmj.chat_id
  LEFT JOIN handle h ON h.ROWID = m.handle_id
  WHERE m.ROWID IN (
    SELECT DISTINCT j.message_id FROM chat_message_join j
    JOIN message candidate ON candidate.ROWID = j.message_id
    JOIN chat owner ON owner.ROWID = j.chat_id
    WHERE j.message_id > ? ORDER BY j.message_id LIMIT ${pageSize}
  )
  ORDER BY m.ROWID
`

export function chatAccess(db: Database) {
  const fromDM = `
    FROM chat c
    JOIN chat_handle_join chj ON chj.chat_id = c.ROWID
    JOIN handle h ON h.ROWID = chj.handle_id
    WHERE c.style = 45`
  const participants = db.query<{ handle: string }, [string]>(
    'SELECT LOWER(h.id) AS handle ' + fromDM + ' AND c.guid = ?',
  )
  const chats = db.query<{ guid: string }, [string]>(
    'SELECT DISTINCT c.guid ' + fromDM + ' AND LOWER(h.id) IN (SELECT value FROM json_each(?))',
  )
  return {
    // Never cache a chat's authorization. Its current style and participants
    // must be checked again for every reply and history request.
    allows(guid: string, groups: object, handles: Set<string>) {
      return Object.hasOwn(groups, guid) || participants.all(guid).some(row => handles.has(row.handle))
    },
    all(groups: object, handles: Set<string>) {
      const result = new Set(Object.keys(groups))
      if (handles.size) {
        for (const { guid } of chats.all(JSON.stringify([...handles]))) result.add(guid)
      }
      return [...result]
    },
  }
}
