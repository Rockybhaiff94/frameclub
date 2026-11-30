import { relations } from 'drizzle-orm';
import {
  boolean,
  doublePrecision,
  index,
  integer,
  pgTable,
  serial,
  text,
  timestamp,
  uniqueIndex,
} from 'drizzle-orm/pg-core';

// 1. Users
export const users = pgTable('users', {
  id: serial('id').primaryKey(),
  uid: text('uid').notNull().unique(),
  username: text('username').notNull(),
  displayName: text('display_name').notNull(),
  email: text('email'),
  avatarUrl: text('avatar_url'),
  role: text('role').notNull().default('member'),
  createdAt: timestamp('created_at').defaultNow().notNull(),
  updatedAt: timestamp('updated_at').defaultNow().notNull(),
});

// 2. Discord Accounts
export const discordAccounts = pgTable('discord_accounts', {
  id: serial('id').primaryKey(),
  userId: integer('user_id')
    .references(() => users.id, { onDelete: 'cascade' })
    .notNull()
    .unique(),
  discordUserId: text('discord_user_id').notNull().unique(),
  username: text('username').notNull(),
  globalName: text('global_name'),
  avatarHash: text('avatar_hash'),
  encryptedAccessToken: text('encrypted_access_token'),
  tokenExpiresAt: timestamp('token_expires_at'),
  updatedAt: timestamp('updated_at').defaultNow().notNull(),
});

// 3. Google Accounts
export const googleAccounts = pgTable('google_accounts', {
  id: serial('id').primaryKey(),
  userId: integer('user_id')
    .references(() => users.id, { onDelete: 'cascade' })
    .notNull()
    .unique(),
  googleSub: text('google_sub').notNull(),
  email: text('email').notNull(),
  scope: text('scope').notNull().default('https://www.googleapis.com/auth/drive.readonly'),
  encryptedAccessToken: text('encrypted_access_token'),
  tokenExpiresAt: timestamp('token_expires_at'),
  driveConnected: boolean('drive_connected').notNull().default(true),
  updatedAt: timestamp('updated_at').defaultNow().notNull(),
});

// 4. Drive Files
export const driveFiles = pgTable(
  'drive_files',
  {
    id: serial('id').primaryKey(),
    ownerUserId: integer('owner_user_id')
      .references(() => users.id, { onDelete: 'cascade' })
      .notNull(),
    driveFileId: text('drive_file_id').notNull(),
    name: text('name').notNull(),
    mimeType: text('mime_type').notNull(),
    sizeBytes: text('size_bytes').notNull().default('0'),
    durationSec: integer('duration_sec').notNull().default(0),
    thumbnailUrl: text('thumbnail_url'),
    driveCreatedTime: text('drive_created_time'),
    canDownload: boolean('can_download').notNull().default(true),
    sharingAuthorized: boolean('sharing_authorized').notNull().default(false),
    updatedAt: timestamp('updated_at').defaultNow().notNull(),
  },
  (table) => [
    uniqueIndex('drive_files_owner_file_idx').on(table.ownerUserId, table.driveFileId),
  ]
);

// 5. Movies
export const movies = pgTable(
  'movies',
  {
    id: serial('id').primaryKey(),
    slug: text('slug').notNull().unique(),
    title: text('title').notNull(),
    description: text('description').notNull(),
    genre: text('genre').notNull().default('Drama'),
    releaseYear: integer('release_year').notNull().default(2026),
    durationSec: integer('duration_sec').notNull().default(1800),
    posterUrl: text('poster_url').notNull(),
    backdropUrl: text('backdrop_url').notNull(),
    sourceType: text('source_type').notNull().default('open_cinema'), // 'drive' | 'open_cinema'
    driveFileRecordId: integer('drive_file_record_id').references(() => driveFiles.id, {
      onDelete: 'set null',
    }),
    publisherUserId: integer('publisher_user_id')
      .references(() => users.id, { onDelete: 'cascade' })
      .notNull(),
    publisherName: text('publisher_name').notNull(),
    visibility: text('visibility').notNull().default('public'), // 'public' | 'unlisted' | 'private'
    sharingConsentConfirmed: boolean('sharing_consent_confirmed').notNull().default(true),
    viewsCount: integer('views_count').notNull().default(0),
    likesCount: integer('likes_count').notNull().default(0),
    isFeatured: boolean('is_featured').notNull().default(false),
    createdAt: timestamp('created_at').defaultNow().notNull(),
  },
  (table) => [
    index('movies_visibility_created_idx').on(table.visibility, table.createdAt),
    index('movies_publisher_idx').on(table.publisherUserId),
  ]
);

// 6. Movie Likes
export const movieLikes = pgTable(
  'movie_likes',
  {
    id: serial('id').primaryKey(),
    movieId: integer('movie_id')
      .references(() => movies.id, { onDelete: 'cascade' })
      .notNull(),
    userId: integer('user_id')
      .references(() => users.id, { onDelete: 'cascade' })
      .notNull(),
    createdAt: timestamp('created_at').defaultNow().notNull(),
  },
  (table) => [uniqueIndex('movie_likes_movie_user_idx').on(table.movieId, table.userId)]
);

// 7. Movie Views (unique per user to prevent refresh inflation + tracks resume position)
export const movieViews = pgTable(
  'movie_views',
  {
    id: serial('id').primaryKey(),
    movieId: integer('movie_id')
      .references(() => movies.id, { onDelete: 'cascade' })
      .notNull(),
    userId: integer('user_id')
      .references(() => users.id, { onDelete: 'cascade' })
      .notNull(),
    lastPositionSec: doublePrecision('last_position_sec').notNull().default(0),
    watchedAt: timestamp('watched_at').defaultNow().notNull(),
  },
  (table) => [uniqueIndex('movie_views_movie_user_idx').on(table.movieId, table.userId)]
);

// 8. Watchlists
export const watchlists = pgTable(
  'watchlists',
  {
    id: serial('id').primaryKey(),
    userId: integer('user_id')
      .references(() => users.id, { onDelete: 'cascade' })
      .notNull(),
    movieId: integer('movie_id')
      .references(() => movies.id, { onDelete: 'cascade' })
      .notNull(),
    createdAt: timestamp('created_at').defaultNow().notNull(),
  },
  (table) => [uniqueIndex('watchlists_user_movie_idx').on(table.userId, table.movieId)]
);

// 9. Watch Rooms
export const watchRooms = pgTable(
  'watch_rooms',
  {
    id: serial('id').primaryKey(),
    code: text('code').notNull().unique(),
    name: text('name').notNull(),
    movieId: integer('movie_id')
      .references(() => movies.id, { onDelete: 'cascade' })
      .notNull(),
    hostUserId: integer('host_user_id')
      .references(() => users.id, { onDelete: 'cascade' })
      .notNull(),
    discordInstanceId: text('discord_instance_id'),
    discordChannelId: text('discord_channel_id'),
    visibility: text('visibility').notNull().default('public'), // 'public' | 'private'
    accessMode: text('access_mode').notNull().default('open'), // 'open' | 'approval' | 'invite_only'
    passwordHash: text('password_hash'),
    status: text('status').notNull().default('active'), // 'active' | 'ended'
    allowMemberInvites: boolean('allow_member_invites').notNull().default(true),
    createdAt: timestamp('created_at').defaultNow().notNull(),
    endedAt: timestamp('ended_at'),
  },
  (table) => [
    index('watch_rooms_status_visibility_idx').on(table.status, table.visibility),
    index('watch_rooms_discord_instance_idx').on(table.discordInstanceId),
  ]
);

// 10. Room Participants
export const roomParticipants = pgTable(
  'room_participants',
  {
    id: serial('id').primaryKey(),
    roomId: integer('room_id')
      .references(() => watchRooms.id, { onDelete: 'cascade' })
      .notNull(),
    userId: integer('user_id')
      .references(() => users.id, { onDelete: 'cascade' })
      .notNull(),
    displayName: text('display_name').notNull(),
    avatarUrl: text('avatar_url'),
    role: text('role').notNull().default('participant'), // 'host' | 'participant'
    status: text('status').notNull().default('joined'), // 'joined' | 'pending' | 'kicked' | 'left'
    joinedAt: timestamp('joined_at').defaultNow().notNull(),
    lastSeenAt: timestamp('last_seen_at').defaultNow().notNull(),
  },
  (table) => [
    uniqueIndex('room_participants_room_user_idx').on(table.roomId, table.userId),
    index('room_participants_room_status_idx').on(table.roomId, table.status),
  ]
);

// 11. Room Invitations
export const roomInvitations = pgTable('room_invitations', {
  id: serial('id').primaryKey(),
  roomId: integer('room_id')
    .references(() => watchRooms.id, { onDelete: 'cascade' })
    .notNull(),
  createdByUserId: integer('created_by_user_id')
    .references(() => users.id, { onDelete: 'cascade' })
    .notNull(),
  token: text('token').notNull().unique(),
  maxUses: integer('max_uses').notNull().default(25),
  usesCount: integer('uses_count').notNull().default(0),
  expiresAt: timestamp('expires_at').notNull(),
  createdAt: timestamp('created_at').defaultNow().notNull(),
});

// 12. Playback States
export const playbackStates = pgTable('playback_states', {
  id: serial('id').primaryKey(),
  roomId: integer('room_id')
    .references(() => watchRooms.id, { onDelete: 'cascade' })
    .notNull()
    .unique(),
  movieId: integer('movie_id')
    .references(() => movies.id, { onDelete: 'cascade' })
    .notNull(),
  isPlaying: boolean('is_playing').notNull().default(false),
  positionSec: doublePrecision('position_sec').notNull().default(0),
  playbackRate: doublePrecision('playback_rate').notNull().default(1.0),
  lastSyncAt: timestamp('last_sync_at').defaultNow().notNull(),
  updatedByUserId: integer('updated_by_user_id').references(() => users.id, {
    onDelete: 'set null',
  }),
});

// 13. Chat Messages
export const chatMessages = pgTable(
  'chat_messages',
  {
    id: serial('id').primaryKey(),
    roomId: integer('room_id')
      .references(() => watchRooms.id, { onDelete: 'cascade' })
      .notNull(),
    userId: integer('user_id')
      .references(() => users.id, { onDelete: 'cascade' })
      .notNull(),
    authorName: text('author_name').notNull(),
    authorAvatar: text('author_avatar'),
    content: text('content').notNull(),
    messageType: text('message_type').notNull().default('text'), // 'text' | 'reaction' | 'system'
    deletedAt: timestamp('deleted_at'),
    deletedByUserId: integer('deleted_by_user_id').references(() => users.id, {
      onDelete: 'set null',
    }),
    createdAt: timestamp('created_at').defaultNow().notNull(),
  },
  (table) => [index('chat_messages_room_created_idx').on(table.roomId, table.createdAt)]
);

// 14. Notifications
export const notifications = pgTable(
  'notifications',
  {
    id: serial('id').primaryKey(),
    userId: integer('user_id')
      .references(() => users.id, { onDelete: 'cascade' })
      .notNull(),
    type: text('type').notNull(),
    title: text('title').notNull(),
    body: text('body').notNull(),
    roomCode: text('room_code'),
    readAt: timestamp('read_at'),
    createdAt: timestamp('created_at').defaultNow().notNull(),
  },
  (table) => [index('notifications_user_created_idx').on(table.userId, table.createdAt)]
);

// Relations
export const usersRelations = relations(users, ({ one, many }) => ({
  discordAccount: one(discordAccounts, {
    fields: [users.id],
    references: [discordAccounts.userId],
  }),
  googleAccount: one(googleAccounts, {
    fields: [users.id],
    references: [googleAccounts.userId],
  }),
  driveFiles: many(driveFiles),
  movies: many(movies),
  likes: many(movieLikes),
  views: many(movieViews),
  watchlists: many(watchlists),
  hostedRooms: many(watchRooms),
  participations: many(roomParticipants),
  notifications: many(notifications),
}));

export const moviesRelations = relations(movies, ({ one, many }) => ({
  publisher: one(users, {
    fields: [movies.publisherUserId],
    references: [users.id],
  }),
  driveFile: one(driveFiles, {
    fields: [movies.driveFileRecordId],
    references: [driveFiles.id],
  }),
  likes: many(movieLikes),
  views: many(movieViews),
  watchRooms: many(watchRooms),
}));

export const watchRoomsRelations = relations(watchRooms, ({ one, many }) => ({
  movie: one(movies, {
    fields: [watchRooms.movieId],
    references: [movies.id],
  }),
  host: one(users, {
    fields: [watchRooms.hostUserId],
    references: [users.id],
  }),
  playbackState: one(playbackStates, {
    fields: [watchRooms.id],
    references: [playbackStates.roomId],
  }),
  participants: many(roomParticipants),
  invitations: many(roomInvitations),
  messages: many(chatMessages),
}));
