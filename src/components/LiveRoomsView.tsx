import { useState, type FormEvent } from 'react';
import { KeyRound, Lock, Plus, Radio, Users } from 'lucide-react';
import type { WatchRoomSummary } from '../types';
import { sortLiveRoomsByAudience } from '../lib/homeSlides';
import { formatTimecode } from '../lib/syncEngine';
import { MediaPoster } from './MediaPoster';

interface LiveRoomsViewProps {
  rooms: WatchRoomSummary[];
  onJoinRoom: (roomCode: string, password?: string) => void;
  onOpenCreateRoom: () => void;
}

export function LiveRoomsView({
  rooms,
  onJoinRoom,
  onOpenCreateRoom,
}: LiveRoomsViewProps) {
  const [joinCode, setJoinCode] = useState('');
  const [joinPassword, setJoinPassword] = useState('');
  const sortedRooms = sortLiveRoomsByAudience(rooms);

  const handleJoinByCode = (e: FormEvent) => {
    e.preventDefault();
    const cleaned = joinCode.trim().toUpperCase();
    if (!cleaned) return;
    onJoinRoom(cleaned, joinPassword.trim() || undefined);
  };

  return (
    <div className="mx-auto max-w-[1440px] space-y-8 px-4 py-8 sm:px-6 lg:px-8">
      <div className="flex flex-col justify-between gap-4 border-b-2 border-[#1C1917] pb-6 lg:flex-row lg:items-end">
        <div>
          <h1 className="font-display text-3xl font-extrabold tracking-tight text-[#1C1917] sm:text-4xl">
            Live View — All Live Movies
          </h1>
          <p className="mt-1.5 text-sm text-[#57534E]">
            Every active public screening is listed here in real time. Join any room mid-movie to
            sync immediately to the live timestamp.
          </p>
        </div>

        <button
          type="button"
          onClick={onOpenCreateRoom}
          className="paper-btn-primary inline-flex h-11 items-center justify-center gap-2 rounded-xl px-5 text-sm font-bold whitespace-nowrap"
        >
          <Plus className="h-4 w-4" aria-hidden="true" />
          <span>Create Watch Party</span>
        </button>
      </div>

      {/* Direct Private / Invite Code Join Bar */}
      <form
        onSubmit={handleJoinByCode}
        className="paper-panel flex flex-col gap-3 rounded-2xl p-4 sm:flex-row sm:items-end"
      >
        <div className="flex-1">
          <label htmlFor="join-room-code" className="block text-xs font-bold text-[#1C1917]">
            Join by Room Code (Public or Private)
          </label>
          <input
            id="join-room-code"
            type="text"
            value={joinCode}
            onChange={(e) => setJoinCode(e.target.value)}
            placeholder="e.g. WP-HARBOR"
            className="paper-input mt-1.5 w-full rounded-xl px-3 py-2 font-mono text-sm uppercase placeholder:normal-case placeholder:text-[#78716C]"
          />
        </div>
        <div className="sm:w-56">
          <label htmlFor="join-room-pass" className="block text-xs font-bold text-[#1C1917]">
            Passcode (if private)
          </label>
          <input
            id="join-room-pass"
            type="password"
            value={joinPassword}
            onChange={(e) => setJoinPassword(e.target.value)}
            placeholder="Optional"
            className="paper-input mt-1.5 w-full rounded-xl px-3 py-2 text-sm placeholder:text-[#78716C]"
          />
        </div>
        <button
          type="submit"
          className="paper-btn-mustard inline-flex h-10 items-center justify-center gap-1.5 rounded-xl px-5 text-sm font-bold whitespace-nowrap"
        >
          <KeyRound className="h-4 w-4" aria-hidden="true" />
          <span>Enter Room</span>
        </button>
      </form>

      {/* Live Public Room Cards */}
      {sortedRooms.length === 0 ? (
        <div className="paper-card flex flex-col items-center justify-center rounded-2xl px-6 py-20 text-center">
          <Radio className="h-10 w-10 text-[#57534E]" aria-hidden="true" />
          <h2 className="mt-4 font-display text-xl font-bold text-[#1C1917]">
            No Active Public Rooms
          </h2>
          <p className="mt-1 max-w-md text-sm text-[#57534E]">
            Start a public or private watch party now and invite friends from your Discord channel.
          </p>
        </div>
      ) : (
        <div className="grid grid-cols-1 gap-6 md:grid-cols-2 lg:grid-cols-3">
          {sortedRooms.map((room) => (
            <article
              key={room.code}
              className="paper-card paper-card-hover flex flex-col overflow-hidden rounded-2xl"
            >
              <div className="relative aspect-[16/9] w-full overflow-hidden border-b-2 border-[#1C1917] bg-[#1C1917]">
                <MediaPoster
                  src={room.movieBackdropUrl}
                  alt={`${room.movieTitle} screening`}
                  title={room.movieTitle}
                  className="h-full w-full object-cover"
                />
                <div className="pointer-events-none absolute inset-0 bg-gradient-to-t from-[#1C1917]/90 via-[#1C1917]/20 to-transparent" />

                <div className="absolute inset-x-4 bottom-3 flex items-center justify-between text-xs text-[#FFFDF8]">
                  <span className="inline-flex items-center gap-1.5 font-semibold">
                    <Radio
                      className={`h-3.5 w-3.5 ${room.isPlaying ? 'text-[#E04332]' : 'text-[#F4B83A]'}`}
                      aria-hidden="true"
                    />
                    <span>{room.isPlaying ? 'Playing Now' : 'Paused'}</span>
                    <span aria-hidden="true">·</span>
                    <span className="font-mono tabular-nums">
                      {formatTimecode(room.positionSec)} / {formatTimecode(room.movieDurationSec)}
                    </span>
                  </span>
                  <span className="inline-flex items-center gap-1 font-mono font-semibold tabular-nums">
                    <Users className="h-3.5 w-3.5 text-[#F4B83A]" aria-hidden="true" />
                    <span>{room.viewerCount}</span>
                  </span>
                </div>
              </div>

              <div className="flex flex-1 flex-col justify-between p-5">
                <div>
                  <div className="flex items-center justify-between gap-2">
                    <h2 className="truncate font-display text-lg font-bold text-[#1C1917]">
                      {room.name}
                    </h2>
                    <span className="font-mono text-xs font-semibold text-[#57534E]">
                      {room.code}
                    </span>
                  </div>
                  <p className="mt-1 truncate text-sm font-semibold text-[#1C1917]">
                    {room.movieTitle}
                  </p>
                  <p className="mt-1 text-xs text-[#57534E]">
                    Host: {room.hostName} · {room.movieGenre} ·{' '}
                    {room.accessMode === 'approval' ? 'Request to join' : 'Open access'}
                    {room.hasPassword ? ' · Passcode' : ''}
                  </p>
                </div>

                <div className="mt-5 flex items-center justify-between border-t border-dashed border-[#1C1917]/25 pt-4">
                  <span className="text-xs text-[#57534E]">
                    {room.hasPassword ? (
                      <span className="inline-flex items-center gap-1 font-medium text-[#1C1917]">
                        <Lock className="h-3.5 w-3.5 text-[#E04332]" aria-hidden="true" />
                        <span>Passcode protected</span>
                      </span>
                    ) : (
                      'Syncs to live position'
                    )}
                  </span>
                  <button
                    type="button"
                    onClick={() => onJoinRoom(room.code)}
                    aria-label={`Join ${room.name}`}
                    className="paper-btn-primary inline-flex h-10 items-center rounded-xl px-4 text-xs font-bold whitespace-nowrap"
                  >
                    {room.accessMode === 'approval' ? 'Request Join' : 'Join Now'}
                  </button>
                </div>
              </div>
            </article>
          ))}
        </div>
      )}
    </div>
  );
}
