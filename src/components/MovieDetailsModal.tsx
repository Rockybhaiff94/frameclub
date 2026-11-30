import { useCallback, useEffect, useState, type FormEvent } from 'react';
import {
  Bookmark,
  Check,
  Copy,
  Edit3,
  Film,
  Flag,
  Heart,
  Loader2,
  MessageSquare,
  Play,
  Radio,
  Shield,
  Trash2,
  X,
} from 'lucide-react';
import type { MovieCommentItem, MovieDetailsResponse, MovieItem, UserProfile } from '../types';
import { api } from '../lib/api';
import { formatTimecode } from '../lib/syncEngine';
import { MediaPoster } from './MediaPoster';

interface MovieDetailsModalProps {
  movieId: number;
  currentUser: UserProfile;
  onClose: () => void;
  onStartParty: (movie: MovieItem) => void;
  onJoinRoom: (roomCode: string) => void;
  onToggleLike: (movieId: number) => void;
  onToggleWatchlist: (movieId: number) => void;
  onMovieMutated: () => Promise<void>;
  onNotify: (msg: string) => void;
}

export function MovieDetailsModal({
  movieId,
  currentUser,
  onClose,
  onStartParty,
  onJoinRoom,
  onToggleLike,
  onToggleWatchlist,
  onMovieMutated,
  onNotify,
}: MovieDetailsModalProps) {
  const [details, setDetails] = useState<MovieDetailsResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  // Comment state
  const [commentText, setCommentText] = useState('');
  const [postingComment, setPostingComment] = useState(false);
  const [editingCommentId, setEditingCommentId] = useState<number | null>(null);
  const [editText, setEditText] = useState('');

  // Report state
  const [showReportForm, setShowReportForm] = useState(false);
  const [reportReason, setReportReason] = useState('Copyright or unauthorized share');
  const [reportDetails, setReportDetails] = useState('');
  const [submittingReport, setSubmittingReport] = useState(false);

  // Owner manage state
  const [savingVisibility, setSavingVisibility] = useState(false);
  const [copiedUnlisted, setCopiedUnlisted] = useState(false);
  const [confirmRemove, setConfirmRemove] = useState(false);
  const [removing, setRemoving] = useState(false);

  const loadDetails = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await api.getMovieDetails(movieId);
      setDetails(res);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to load movie details.');
    } finally {
      setLoading(false);
    }
  }, [movieId]);

  useEffect(() => {
    void loadDetails();
  }, [loadDetails]);

  const handleAddComment = async (e: FormEvent) => {
    e.preventDefault();
    const content = commentText.trim();
    if (!content) return;
    setPostingComment(true);
    try {
      const res = await api.addMovieComment(movieId, content);
      setDetails((prev) =>
        prev
          ? {
              ...prev,
              comments: [res.comment, ...prev.comments],
              movie: {
                ...prev.movie,
                commentsCount: (prev.movie.commentsCount ?? 0) + 1,
              },
            }
          : prev
      );
      setCommentText('');
      onNotify('Comment posted.');
    } catch (err) {
      onNotify(err instanceof Error ? err.message : 'Unable to post comment.');
    } finally {
      setPostingComment(false);
    }
  };

  const handleSaveEdit = async (comment: MovieCommentItem) => {
    const content = editText.trim();
    if (!content) return;
    try {
      const res = await api.editMovieComment(movieId, comment.id, content);
      setDetails((prev) =>
        prev
          ? {
              ...prev,
              comments: prev.comments.map((c) => (c.id === comment.id ? res.comment : c)),
            }
          : prev
      );
      setEditingCommentId(null);
      setEditText('');
      onNotify('Comment updated.');
    } catch (err) {
      onNotify(err instanceof Error ? err.message : 'Unable to edit comment.');
    }
  };

  const handleDeleteComment = async (commentId: number) => {
    try {
      await api.deleteMovieComment(movieId, commentId);
      setDetails((prev) =>
        prev
          ? {
              ...prev,
              comments: prev.comments.filter((c) => c.id !== commentId),
              movie: {
                ...prev.movie,
                commentsCount: Math.max(0, (prev.movie.commentsCount ?? 1) - 1),
              },
            }
          : prev
      );
      onNotify('Comment removed.');
    } catch (err) {
      onNotify(err instanceof Error ? err.message : 'Unable to delete comment.');
    }
  };

  const handleSubmitReport = async (e: FormEvent) => {
    e.preventDefault();
    setSubmittingReport(true);
    try {
      await api.reportMovie(movieId, {
        reason: reportReason,
        details: reportDetails.trim() || undefined,
      });
      setShowReportForm(false);
      setReportDetails('');
      onNotify('Report submitted for moderation review.');
    } catch (err) {
      onNotify(err instanceof Error ? err.message : 'Unable to submit report.');
    } finally {
      setSubmittingReport(false);
    }
  };

  const handleVisibilityChange = async (nextVis: 'public' | 'unlisted' | 'private') => {
    setSavingVisibility(true);
    try {
      await api.updateMovie(movieId, { visibility: nextVis });
      await Promise.all([loadDetails(), onMovieMutated()]);
      onNotify(`Visibility updated to ${nextVis}.`);
    } catch (err) {
      onNotify(err instanceof Error ? err.message : 'Unable to update visibility.');
    } finally {
      setSavingVisibility(false);
    }
  };

  const handleRemoveMovie = async () => {
    setRemoving(true);
    try {
      await api.deleteMovie(movieId);
      await onMovieMutated();
      onNotify('Removed from library. Your original Google Drive file was not modified.');
      onClose();
    } catch (err) {
      onNotify(err instanceof Error ? err.message : 'Unable to remove movie.');
      setRemoving(false);
    }
  };

  const handleCopyUnlistedLink = async () => {
    if (!details?.movie.unlistedToken) return;
    const url = `${window.location.origin}/?movie=${details.movie.id}&token=${encodeURIComponent(details.movie.unlistedToken)}`;
    try {
      await navigator.clipboard.writeText(url);
      setCopiedUnlisted(true);
      onNotify('Unlisted share link copied.');
      setTimeout(() => setCopiedUnlisted(false), 1800);
    } catch {
      onNotify(url);
    }
  };

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="movie-details-title"
      className="fixed inset-0 z-50 flex items-center justify-center bg-[#1C1917]/65 p-3 sm:p-5 backdrop-blur-xs"
    >
      <div className="paper-panel flex max-h-[92vh] w-full max-w-3xl flex-col overflow-hidden rounded-2xl">
        {/* Top bar */}
        <div className="flex items-center justify-between gap-4 border-b-2 border-[#1C1917] bg-[#FFFDF8] px-6 py-4">
          <div className="flex items-center gap-2">
            <Film className="h-5 w-5 text-[#E04332]" aria-hidden="true" />
            <h2
              id="movie-details-title"
              className="font-display text-xl font-extrabold tracking-tight text-[#1C1917]"
            >
              {details?.movie.title ?? 'Movie Details'}
            </h2>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close movie details dialog"
            className="inline-flex h-9 w-9 items-center justify-center rounded-xl border-2 border-transparent text-[#57534E] hover:border-[#1C1917] hover:bg-[#F3ECDE] hover:text-[#1C1917]"
          >
            <X className="h-5 w-5" />
          </button>
        </div>

        <div className="flex-1 space-y-6 overflow-y-auto px-6 py-5">
          {loading ? (
            <div className="flex items-center justify-center py-16 text-sm text-[#57534E]">
              <Loader2 className="mr-2 h-5 w-5 animate-spin text-[#E04332]" aria-hidden="true" />
              <span>Loading film metadata &amp; community notes...</span>
            </div>
          ) : error || !details ? (
            <div className="rounded-xl border-2 border-[#E04332] bg-[#E04332]/10 p-5 text-center text-sm font-semibold text-[#991B1B]">
              {error ?? 'Movie unavailable.'}
            </div>
          ) : (
            <>
              {/* Hero Poster & Metadata */}
              <div className="grid grid-cols-1 gap-5 sm:grid-cols-12">
                <div className="overflow-hidden rounded-xl border-2 border-[#1C1917] bg-[#1C1917] sm:col-span-5">
                  <div className="aspect-video w-full sm:aspect-[16/11]">
                    <MediaPoster
                      src={details.movie.backdropUrl || details.movie.posterUrl}
                      alt={`${details.movie.title} poster`}
                      title={details.movie.title}
                      className="h-full w-full object-cover"
                    />
                  </div>
                </div>

                <div className="flex flex-col justify-between gap-3 sm:col-span-7">
                  <div>
                    <p className="text-xs font-bold text-[#E04332]">
                      {details.movie.genre} · {details.movie.releaseYear} ·{' '}
                      {details.movie.visibility.toUpperCase()}
                    </p>
                    <p className="mt-2 text-sm leading-relaxed text-[#1C1917]">
                      {details.movie.description}
                    </p>

                    <dl className="mt-3 grid grid-cols-2 gap-x-4 gap-y-1.5 rounded-xl border-2 border-[#1C1917]/20 bg-[#FAF6EE] p-3 text-xs">
                      <div>
                        <dt className="text-[#57534E]">Owner / Author</dt>
                        <dd className="font-bold text-[#1C1917]">{details.movie.publisherName}</dd>
                      </div>
                      <div>
                        <dt className="text-[#57534E]">Duration</dt>
                        <dd className="font-mono font-bold tabular-nums text-[#1C1917]">
                          {formatTimecode(details.movie.durationSec)}
                        </dd>
                      </div>
                      <div>
                        <dt className="text-[#57534E]">Format &amp; Quality</dt>
                        <dd className="font-semibold text-[#1C1917]">
                          {details.movie.mediaFormat ?? 'MP4'} · {details.movie.qualityLabel ?? '1080p HD'}
                        </dd>
                      </div>
                      <div>
                        <dt className="text-[#57534E]">Audio / Subtitles</dt>
                        <dd className="truncate font-semibold text-[#1C1917]">
                          {details.audioTracks.join(', ')}
                          {details.subtitleTracks.length > 0
                            ? ` · CC: ${details.subtitleTracks.join(', ')}`
                            : ''}
                        </dd>
                      </div>
                    </dl>
                  </div>

                  {/* Action Row */}
                  <div className="flex flex-wrap items-center gap-2">
                    {details.activeRooms[0] ? (
                      <button
                        type="button"
                        onClick={() => {
                          onClose();
                          onJoinRoom(details.activeRooms[0].code);
                        }}
                        className="paper-btn-primary inline-flex h-10 items-center gap-1.5 rounded-xl px-4 text-xs font-bold whitespace-nowrap"
                      >
                        <Radio className="h-4 w-4" aria-hidden="true" />
                        <span>Join Live ({details.activeRooms[0].viewerCount})</span>
                      </button>
                    ) : null}

                    <button
                      type="button"
                      onClick={() => {
                        onClose();
                        onStartParty(details.movie);
                      }}
                      className="paper-btn-mustard inline-flex h-10 items-center gap-1.5 rounded-xl px-4 text-xs font-bold whitespace-nowrap"
                    >
                      <Play className="h-4 w-4 fill-current" aria-hidden="true" />
                      <span>Host Watch Party</span>
                    </button>

                    <button
                      type="button"
                      onClick={() => {
                        onToggleLike(details.movie.id);
                        setDetails((prev) =>
                          prev
                            ? {
                                ...prev,
                                movie: {
                                  ...prev.movie,
                                  isLiked: !prev.movie.isLiked,
                                  likesCount: prev.movie.isLiked
                                    ? Math.max(0, prev.movie.likesCount - 1)
                                    : prev.movie.likesCount + 1,
                                },
                              }
                            : prev
                        );
                      }}
                      className="paper-btn-secondary inline-flex h-10 items-center gap-1.5 rounded-xl px-3 text-xs font-bold"
                    >
                      <Heart
                        className={`h-4 w-4 ${details.movie.isLiked ? 'fill-[#E04332] text-[#E04332]' : ''}`}
                      />
                      <span className="tabular-nums">{details.movie.likesCount}</span>
                    </button>

                    <button
                      type="button"
                      onClick={() => {
                        onToggleWatchlist(details.movie.id);
                        setDetails((prev) =>
                          prev
                            ? {
                                ...prev,
                                movie: { ...prev.movie, inWatchlist: !prev.movie.inWatchlist },
                              }
                            : prev
                        );
                      }}
                      className="paper-btn-secondary inline-flex h-10 items-center gap-1.5 rounded-xl px-3 text-xs font-bold"
                    >
                      <Bookmark
                        className={`h-4 w-4 ${details.movie.inWatchlist ? 'fill-[#F4B83A] text-[#1C1917]' : ''}`}
                      />
                      <span>{details.movie.inWatchlist ? 'Saved' : 'Save'}</span>
                    </button>

                    <button
                      type="button"
                      onClick={() => setShowReportForm((v) => !v)}
                      aria-label="Report this movie"
                      className="inline-flex h-10 items-center gap-1 rounded-xl border-2 border-transparent px-2.5 text-xs font-semibold text-[#57534E] hover:border-[#1C1917] hover:bg-[#F3ECDE] hover:text-[#1C1917]"
                    >
                      <Flag className="h-3.5 w-3.5" aria-hidden="true" />
                      <span>Report</span>
                    </button>
                  </div>
                </div>
              </div>

              {/* Report Form */}
              {showReportForm && (
                <form
                  onSubmit={handleSubmitReport}
                  className="space-y-3 rounded-xl border-2 border-[#E04332] bg-[#E04332]/10 p-4"
                >
                  <p className="text-xs font-bold text-[#991B1B]">Report Content Issue</p>
                  <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                    <select
                      value={reportReason}
                      onChange={(e) => setReportReason(e.target.value)}
                      aria-label="Report reason"
                      className="paper-input rounded-xl px-3 py-2 text-xs"
                    >
                      <option value="Copyright or unauthorized share">
                        Copyright or unauthorized share
                      </option>
                      <option value="Inappropriate or harmful content">
                        Inappropriate or harmful content
                      </option>
                      <option value="Broken or unplayable stream">Broken or unplayable stream</option>
                      <option value="Spam or misleading metadata">Spam or misleading metadata</option>
                    </select>
                    <input
                      type="text"
                      maxLength={300}
                      value={reportDetails}
                      onChange={(e) => setReportDetails(e.target.value)}
                      placeholder="Optional details..."
                      className="paper-input rounded-xl px-3 py-2 text-xs"
                    />
                  </div>
                  <div className="flex justify-end gap-2">
                    <button
                      type="button"
                      onClick={() => setShowReportForm(false)}
                      className="paper-btn-secondary rounded-lg px-3 py-1.5 text-xs font-semibold"
                    >
                      Cancel
                    </button>
                    <button
                      type="submit"
                      disabled={submittingReport}
                      className="paper-btn-primary rounded-lg px-3.5 py-1.5 text-xs font-bold"
                    >
                      {submittingReport ? 'Submitting...' : 'Submit Report'}
                    </button>
                  </div>
                </form>
              )}

              {/* Owner Management Controls */}
              {details.canManage && (
                <section className="space-y-3 rounded-2xl border-2 border-[#1C1917] bg-[#F3ECDE] p-4">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <h3 className="inline-flex items-center gap-1.5 font-display text-sm font-bold text-[#1C1917]">
                      <Shield className="h-4 w-4 text-[#E04332]" aria-hidden="true" />
                      <span>Owner Access &amp; Library Controls</span>
                    </h3>
                    <div className="flex flex-wrap items-center gap-1.5">
                      {(['public', 'unlisted', 'private'] as const).map((vis) => (
                        <button
                          key={vis}
                          type="button"
                          disabled={savingVisibility}
                          onClick={() => void handleVisibilityChange(vis)}
                          className={`rounded-lg border-2 px-2.5 py-1 text-xs font-bold capitalize transition-all ${
                            details.movie.visibility === vis
                              ? 'border-[#1C1917] bg-[#F4B83A] text-[#1C1917] shadow-[2px_2px_0px_#1C1917]'
                              : 'border-[#1C1917]/30 bg-[#FFFDF8] text-[#57534E] hover:border-[#1C1917]'
                          }`}
                        >
                          {vis}
                        </button>
                      ))}
                    </div>
                  </div>

                  {details.movie.visibility === 'unlisted' && details.movie.unlistedToken && (
                    <div className="flex items-center justify-between gap-2 rounded-xl border-2 border-dashed border-[#1C1917]/30 bg-[#FFFDF8] px-3 py-2 text-xs">
                      <span className="truncate font-mono text-[#57534E]">
                        Unlisted token active — only viewers with the link can open it
                      </span>
                      <button
                        type="button"
                        onClick={handleCopyUnlistedLink}
                        className="paper-btn-secondary inline-flex h-8 items-center gap-1 rounded-lg px-2.5 text-xs font-bold whitespace-nowrap"
                      >
                        {copiedUnlisted ? <Check className="h-3.5 w-3.5" /> : <Copy className="h-3.5 w-3.5" />}
                        <span>{copiedUnlisted ? 'Copied' : 'Copy Unlisted Link'}</span>
                      </button>
                    </div>
                  )}

                  <div className="flex items-center justify-between gap-3 border-t border-dashed border-[#1C1917]/20 pt-2.5">
                    <p className="text-[11px] text-[#57534E]">
                      Removing stops streaming immediately without deleting your original Google Drive file.
                    </p>
                    {!confirmRemove ? (
                      <button
                        type="button"
                        onClick={() => setConfirmRemove(true)}
                        className="paper-btn-secondary inline-flex h-8 items-center gap-1 rounded-lg px-3 text-xs font-bold text-[#B91C1C] whitespace-nowrap"
                      >
                        <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
                        <span>Remove from Library</span>
                      </button>
                    ) : (
                      <div className="flex items-center gap-1.5">
                        <button
                          type="button"
                          disabled={removing}
                          onClick={handleRemoveMovie}
                          className="paper-btn-primary rounded-lg px-3 py-1.5 text-xs font-bold"
                        >
                          {removing ? 'Removing...' : 'Confirm Remove'}
                        </button>
                        <button
                          type="button"
                          onClick={() => setConfirmRemove(false)}
                          className="paper-btn-secondary rounded-lg px-2.5 py-1.5 text-xs font-semibold"
                        >
                          Cancel
                        </button>
                      </div>
                    )}
                  </div>
                </section>
              )}

              {/* Community Comments */}
              <section className="space-y-4 border-t-2 border-dashed border-[#1C1917]/25 pt-5">
                <div className="flex items-center justify-between">
                  <h3 className="inline-flex items-center gap-2 font-display text-lg font-bold text-[#1C1917]">
                    <MessageSquare className="h-4 w-4 text-[#E04332]" aria-hidden="true" />
                    <span>Community Comments ({details.comments.length})</span>
                  </h3>
                  <span className="font-mono text-xs tabular-nums text-[#57534E]">
                    {details.movie.viewsCount.toLocaleString()} views
                  </span>
                </div>

                <form onSubmit={handleAddComment} className="flex gap-2">
                  <label htmlFor="movie-comment-input" className="sr-only">
                    Add a comment
                  </label>
                  <input
                    id="movie-comment-input"
                    type="text"
                    maxLength={800}
                    value={commentText}
                    onChange={(e) => setCommentText(e.target.value)}
                    placeholder="Share your thoughts on this film..."
                    className="paper-input flex-1 rounded-xl px-3.5 py-2 text-sm placeholder:text-[#78716C]"
                  />
                  <button
                    type="submit"
                    disabled={postingComment || !commentText.trim()}
                    className="paper-btn-primary rounded-xl px-4 py-2 text-xs font-bold disabled:opacity-50 whitespace-nowrap"
                  >
                    {postingComment ? 'Posting...' : 'Post Comment'}
                  </button>
                </form>

                {details.comments.length === 0 ? (
                  <p className="text-sm text-[#57534E]">
                    No comments yet. Be the first viewer to leave a note.
                  </p>
                ) : (
                  <ul className="space-y-3">
                    {details.comments.map((c) => {
                      const isAuthor = c.userId === currentUser.id;
                      const canDelete = isAuthor || details.canManage;
                      const isEditing = editingCommentId === c.id;
                      return (
                        <li
                          key={c.id}
                          className="rounded-xl border-2 border-[#1C1917]/20 bg-[#FAF6EE] p-3.5"
                        >
                          <div className="flex items-center justify-between gap-2">
                            <div className="flex items-center gap-2">
                              <span className="flex h-6 w-6 items-center justify-center rounded-md border border-[#1C1917] bg-[#F4B83A] font-display text-xs font-bold text-[#1C1917]">
                                {c.authorName.slice(0, 1).toUpperCase()}
                              </span>
                              <span className="text-xs font-bold text-[#1C1917]">{c.authorName}</span>
                              <time className="font-mono text-[10px] text-[#78716C]">
                                {new Date(c.createdAt).toLocaleDateString()}
                                {c.editedAt ? ' (edited)' : ''}
                              </time>
                            </div>
                            <div className="flex items-center gap-1">
                              {isAuthor && !isEditing && (
                                <button
                                  type="button"
                                  onClick={() => {
                                    setEditingCommentId(c.id);
                                    setEditText(c.content);
                                  }}
                                  aria-label="Edit your comment"
                                  className="inline-flex h-7 w-7 items-center justify-center rounded-lg text-[#57534E] hover:bg-[#F3ECDE] hover:text-[#1C1917]"
                                >
                                  <Edit3 className="h-3.5 w-3.5" />
                                </button>
                              )}
                              {canDelete && (
                                <button
                                  type="button"
                                  onClick={() => void handleDeleteComment(c.id)}
                                  aria-label="Delete comment"
                                  className="inline-flex h-7 w-7 items-center justify-center rounded-lg text-[#57534E] hover:bg-[#E04332]/15 hover:text-[#B91C1C]"
                                >
                                  <Trash2 className="h-3.5 w-3.5" />
                                </button>
                              )}
                            </div>
                          </div>

                          {isEditing ? (
                            <div className="mt-2 flex gap-2">
                              <input
                                type="text"
                                maxLength={800}
                                value={editText}
                                onChange={(e) => setEditText(e.target.value)}
                                aria-label="Edit comment text"
                                className="paper-input flex-1 rounded-lg px-2.5 py-1.5 text-sm"
                              />
                              <button
                                type="button"
                                onClick={() => void handleSaveEdit(c)}
                                className="paper-btn-primary rounded-lg px-3 py-1.5 text-xs font-bold"
                              >
                                Save
                              </button>
                              <button
                                type="button"
                                onClick={() => setEditingCommentId(null)}
                                className="paper-btn-secondary rounded-lg px-2.5 py-1.5 text-xs font-semibold"
                              >
                                Cancel
                              </button>
                            </div>
                          ) : (
                            <p className="mt-1.5 break-words text-sm text-[#1C1917]">{c.content}</p>
                          )}
                        </li>
                      );
                    })}
                  </ul>
                )}
              </section>
            </>
          )}
        </div>
      </div>
    </div>
  );
}
