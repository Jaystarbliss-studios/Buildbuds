import test from 'node:test';
import assert from 'node:assert/strict';
import {
  shouldGroupWithPreviousMessage,
  annotateMessageGrouping,
  computeAccurateOnlineMembers,
  computeNextThreadReplyCount,
  computeEffectiveReplyCount,
  evaluateHorizontalSwipeGesture,
  evaluateMessageSwipeToReply,
  resolveJumpToMessageTarget,
  buildPinMessagePatch,
  computeVisibleMessageWindow,
  evaluateChatComposerKeyDown,
  isFocusComposerShortcut,
  shouldShowScrollToBottomButton,
  resolveMentionedTargets,
  computeChannelUnreadState,
  createNewestFirstMessageId,
  reconcileChannelMessagesAfterSnapshot,
  reconcileShowcaseMessages,
  filterCachedChannelMessagesJson,
  parseHubDeepLinkParams,
  resolveStandaloneInitialRoute,
  extractReportTimestampMillis,
  sortReportsNewestFirst,
  resolveReportInspectMessageId,
  resolveReportTargetUserId,
  groupOpenReportCountByUserId,
  buildModerationReportJumpUrl,
  resolveActiveStreamId,
  evaluateOnlinePresenceEntries,
  PRESENCE_HEARTBEAT_INTERVAL_MS,
  PRESENCE_ONLINE_TTL_MS,
  PRESENCE_TYPING_WRITE_THROTTLE_MS,
  PRESENCE_TYPING_TTL_MS,
  INITIAL_VISIBLE_MESSAGES_COUNT,
  SCROLL_UP_LOAD_BATCH_SIZE,
  GROUPING_TIME_WINDOW_MS,
  SWIPE_TO_REPLY_THRESHOLD_PX,
  SWIPE_TO_REPLY_MAX_OFFSET_PX,
  getChatCalendarDayKey,
  formatChatDateDividerLabel,
  computeFirstUnreadMessageIndex,
  filterSubGroupsList,
} from './messageGrouping';
import {
  PRESET_AVATARS,
  getDefaultPresetAvatar,
  findPresetAvatar,
  resolveBuilderAvatarUrl,
} from './avatars';
import {
  DEFAULT_COVERS,
  isDefaultStockCover,
  cleanExtractedUrl,
  extractFirstUrl,
  generateLinkPreview,
  resolveMessageLinkPreview,
  normalizeCoverImageUrl,
  normalizeLinkKey,
  inferCategoryFromHintText,
  findDuplicateLinkMessage,
  deduplicateSharedLinks,
  validateVercelGameUrl,
  type DeduplicatableSharedLinkMessage,
} from './moderation';
import {
  isPrivateOrReservedIp,
  validatePublicFetchUrlSyntax,
  extractPreviewMetadataFromHtml,
} from '../../api/link-preview.ts';
import {
  PWA_INSTALL_POPUP_DISMISSED_KEY,
  hasDismissedInstallPopup,
  persistInstallPopupDismissed,
  shouldShowInstallCornerPopup,
} from './usePWAInstall.ts';

test('Discord-style consecutive message grouping combines same-user messages within 5 minutes', () => {
  const baseTime = 1_700_000_000_000;
  const messages = [
    { id: 'm1', channelId: 'general-chat', authorId: 'user-1', createdAtMillis: baseTime },
    { id: 'm2', channelId: 'general-chat', authorId: 'user-1', createdAtMillis: baseTime + 25_000 },
    { id: 'm3', channelId: 'general-chat', authorId: 'user-1', createdAtMillis: baseTime + 60_000 },
    { id: 'm4', channelId: 'general-chat', authorId: 'user-2', createdAtMillis: baseTime + 75_000 },
    { id: 'm5', channelId: 'general-chat', authorId: 'user-1', createdAtMillis: baseTime + 90_000 },
  ];

  const grouped = annotateMessageGrouping(messages);
  assert.equal(grouped[0].isFirstInGroup, true);
  assert.equal(grouped[0].isGroupedWithPrevious, false);

  assert.equal(grouped[1].isFirstInGroup, false);
  assert.equal(grouped[1].isGroupedWithPrevious, true);

  assert.equal(grouped[2].isFirstInGroup, false);
  assert.equal(grouped[2].isGroupedWithPrevious, true);

  // Different user starts a new group
  assert.equal(grouped[3].isFirstInGroup, true);
  assert.equal(grouped[3].isGroupedWithPrevious, false);

  // Original user speaking after someone else starts a fresh group with avatar & username
  assert.equal(grouped[4].isFirstInGroup, true);
  assert.equal(grouped[4].isGroupedWithPrevious, false);
});

test('Consecutive messages from the same user separated by more than 5 minutes start a new group', () => {
  const baseTime = 1_700_000_000_000;
  const prev = {
    id: 'm1',
    channelId: 'general-chat',
    authorId: 'user-1',
    createdAtMillis: baseTime,
  };
  const withinWindow = {
    id: 'm2',
    channelId: 'general-chat',
    authorId: 'user-1',
    createdAtMillis: baseTime + GROUPING_TIME_WINDOW_MS,
  };
  const afterWindow = {
    id: 'm3',
    channelId: 'general-chat',
    authorId: 'user-1',
    createdAtMillis: baseTime + GROUPING_TIME_WINDOW_MS + 1,
  };

  assert.equal(shouldGroupWithPreviousMessage(prev, withinWindow), true);
  assert.equal(shouldGroupWithPreviousMessage(prev, afterWindow), false);
});

test('Predefined avatar collection provides 24 graphical SVG portraits and resolves deterministically', () => {
  assert.ok(PRESET_AVATARS.length >= 20 && PRESET_AVATARS.length <= 30);
  for (const avatar of PRESET_AVATARS) {
    assert.ok(avatar.id.startsWith('avatar-'));
    assert.ok(avatar.dataUrl.startsWith('data:image/svg+xml;utf8,'));
  }

  const chosen = PRESET_AVATARS[3];
  assert.equal(findPresetAvatar(chosen.id)?.id, chosen.id);
  assert.equal(resolveBuilderAvatarUrl(chosen.id, 'uid-123'), chosen.dataUrl);

  // Fallback for users who have not picked a preset avatar yet is deterministic
  const def1 = getDefaultPresetAvatar('user-abc-999');
  const def2 = getDefaultPresetAvatar('user-abc-999');
  assert.equal(def1.id, def2.id);
  assert.equal(resolveBuilderAvatarUrl('', 'user-abc-999'), def1.dataUrl);
});

test('computeAccurateOnlineMembers deduplicates presence by uid and includes active users', () => {
  const now = Date.now();
  const records = [
    {
      uid: 'u1',
      displayName: 'Munachimso',
      avatarColor: '#FFF025',
      activeChannelId: 'general-chat',
      isTyping: false,
      lastSeenMillis: now - 5000,
    },
    {
      uid: 'u1', // duplicate session / snapshot entry
      displayName: 'Munachimso',
      avatarColor: '#FFF025',
      activeChannelId: 'games',
      isTyping: true,
      lastSeenMillis: now - 1000,
    },
    {
      uid: 'u2',
      displayName: 'Jaystarbliss',
      avatarColor: '#B11469',
      activeChannelId: 'general-chat',
      isTyping: false,
      lastSeenMillis: now - 2000,
    },
  ];

  const recentAuthors = [
    {
      uid: 'u3',
      displayName: 'Tobi',
      avatarColor: '#38BDF8',
      activeChannelId: 'general-chat',
      isTyping: false,
      lastSeenMillis: now - 10000,
    },
  ];

  const result = computeAccurateOnlineMembers(records, null, recentAuthors);
  assert.equal(result.length, 3);
  const u1 = result.find((r) => r.uid === 'u1');
  assert.equal(u1?.activeChannelId, 'games');
  assert.equal(u1?.isTyping, true);
});

test('Thread reply counter increments accurately across 3 consecutive replies and self-heals stale counts', () => {
  // Even if initial stored threadCount was 0, replying 3 times increments 1 -> 2 -> 3
  const countAfter1 = computeNextThreadReplyCount(0, 0, 1);
  assert.equal(countAfter1, 1);

  const countAfter2 = computeNextThreadReplyCount(0, 1, 1);
  assert.equal(countAfter2, 2);

  const countAfter3 = computeNextThreadReplyCount(1, 2, 1);
  assert.equal(countAfter3, 3);

  // Deleting one reply from 3 brings it to 2
  const countAfterDelete = computeNextThreadReplyCount(3, 3, -1);
  assert.equal(countAfterDelete, 2);

  // Effective reply count combines live thread replies and inline channel replies
  assert.equal(computeEffectiveReplyCount(1, 3, 0), 3);
  assert.equal(computeEffectiveReplyCount(1, 3, 2), 5);
});

test('Mobile horizontal swipe gesture opens and closes left sidebar cleanly', () => {
  // Swiping right from left edge opens sidebar
  assert.equal(evaluateHorizontalSwipeGesture(24, 300, 120, 310, false), 'open-sidebar');
  // Swiping right from middle of screen (e.g. on a message bubble) does NOT open sidebar
  assert.equal(evaluateHorizontalSwipeGesture(80, 300, 160, 305, false), 'none');
  // Vertical scroll does not trigger sidebar swipe
  assert.equal(evaluateHorizontalSwipeGesture(24, 300, 60, 450, false), 'none');
  // Swiping left when sidebar is open closes sidebar
  assert.equal(evaluateHorizontalSwipeGesture(220, 300, 90, 305, true), 'close-sidebar');
});

test('WhatsApp-style swipe-to-reply gesture triggers reply past threshold and clamps offset', () => {
  // Partial swipe (30px drag < 48px threshold) moves bubble with 0.78x damping (23px) and does not trigger reply yet
  const partial = evaluateMessageSwipeToReply(100, 200, 130, 204);
  assert.equal(partial.offsetPx, 23);
  assert.equal(partial.shouldTriggerReply, false);

  // Full swipe (>= 48px threshold) triggers reply and clamps at 72px
  const full = evaluateMessageSwipeToReply(100, 200, 195, 205);
  assert.equal(full.offsetPx, SWIPE_TO_REPLY_MAX_OFFSET_PX);
  assert.equal(full.shouldTriggerReply, true);
  assert.ok(SWIPE_TO_REPLY_THRESHOLD_PX <= SWIPE_TO_REPLY_MAX_OFFSET_PX);

  // Vertical scrolling on a message does not trigger swipe-to-reply
  const vertical = evaluateMessageSwipeToReply(100, 200, 130, 260);
  assert.equal(vertical.offsetPx, 0);
  assert.equal(vertical.shouldTriggerReply, false);
});

test('resolveJumpToMessageTarget locates original message by ID or author+snippet fallback', () => {
  const stream = [
    { id: 'msg-101', authorName: 'John Rufai', text: 'Welcome to the Build Buds Student Hub!' },
    { id: 'msg-102', authorName: 'Jaystarbliss', text: 'Working on our new 3D physics level today' },
  ];

  // Direct ID match
  assert.equal(resolveJumpToMessageTarget(stream, 'msg-101', 'John Rufai', 'Welcome'), 'msg-101');
  // Fallback when replyToId is missing or legacy
  assert.equal(
    resolveJumpToMessageTarget(stream, undefined, 'Jaystarbliss', 'Working on our new 3D'),
    'msg-102'
  );
  // Missing target returns null
  assert.equal(resolveJumpToMessageTarget(stream, 'non-existent', 'Nobody', 'Nope'), null);
});

test('buildPinMessagePatch toggles pin state and attributes moderator/admin', () => {
  const pinnedPatch = buildPinMessagePatch(false, 'John Rufai', 1700000000000);
  assert.equal(pinnedPatch.isPinned, true);
  assert.equal(pinnedPatch.pinnedBy, 'John Rufai');
  assert.equal(pinnedPatch.pinnedAtMillis, 1700000000000);

  const unpinnedPatch = buildPinMessagePatch(true, 'John Rufai', 1700000050000);
  assert.equal(unpinnedPatch.isPinned, false);
  assert.equal(unpinnedPatch.pinnedBy, '');
  assert.equal(unpinnedPatch.pinnedAtMillis, 0);
});

test('computeAccurateOnlineMembers filters out deleted/unregistered accounts so online count never exceeds registered builders', () => {
  const now = Date.now();
  const registeredUserIds = new Set(['u1', 'u2', 'u3', 'u4']);
  const presenceRecords = [
    {
      uid: 'u1',
      displayName: 'John Rufai',
      avatarColor: '#FFF025',
      activeChannelId: 'general-chat',
      isTyping: false,
      lastSeenMillis: now - 2000,
    },
    {
      uid: 'u2',
      displayName: 'Jaystarbliss studios',
      avatarColor: '#B11469',
      activeChannelId: 'general-chat',
      isTyping: false,
      lastSeenMillis: now - 1000,
    },
    {
      uid: 'deleted-jaystar-old-uid', // Orphaned presence doc from a deleted account
      displayName: 'Jaystarbliss studios',
      avatarColor: '#10B981',
      activeChannelId: 'general-chat',
      isTyping: false,
      lastSeenMillis: now - 4000,
    },
    {
      uid: 'u3',
      displayName: 'FRANCOLIZZY',
      avatarColor: '#C15D00',
      activeChannelId: 'general-chat',
      isTyping: false,
      lastSeenMillis: now - 3000,
    },
    {
      uid: 'u4',
      displayName: 'MUNACHIMSO OSUALA',
      avatarColor: '#A855F7',
      activeChannelId: 'general-chat',
      isTyping: false,
      lastSeenMillis: now - 2500,
    },
  ];

  const result = computeAccurateOnlineMembers(presenceRecords, null, [], registeredUserIds);
  assert.equal(result.length, 4);
  assert.equal(result.filter((m) => m.displayName === 'Jaystarbliss studios').length, 1);
  assert.equal(result.some((m) => m.uid === 'deleted-jaystar-old-uid'), false);
});

test('Mention detection supports @all, dynamic @username filtering, and multi-line textareas', () => {
  const detect = (text: string) => {
    const beforeCursor = text;
    const match = beforeCursor.match(/(?:^|\s)@([a-zA-Z0-9_.\- ]{0,25})$/);
    if (!match) return null;
    const rawQuery = match[1];
    if (rawQuery.includes('\n') || rawQuery.includes('  ')) return null;
    const atIndex = beforeCursor.lastIndexOf('@');
    return { startIndex: atIndex, query: rawQuery.toLowerCase() };
  };

  // Typing just "@" opens all users + @all
  assert.deepEqual(detect('@'), { startIndex: 0, query: '' });
  // Typing "@jo" filters users dynamically
  assert.deepEqual(detect('Hey @Jo'), { startIndex: 4, query: 'jo' });
  // Multi-line message where user presses Enter to start a new line and types @all
  assert.deepEqual(detect('Line one\n@all'), { startIndex: 9, query: 'all' });
});

test('computeVisibleMessageWindow renders only the last few messages initially and loads older batches on scroll up', () => {
  const allMessages = Array.from({ length: 28 }, (_, i) => ({
    id: `m-${i + 1}`,
    text: `Message #${i + 1}`,
  }));

  // 1. Initial load: only last 12 messages (m-17 through m-28) are visible
  const step1 = computeVisibleMessageWindow(
    allMessages,
    INITIAL_VISIBLE_MESSAGES_COUNT,
    SCROLL_UP_LOAD_BATCH_SIZE
  );
  assert.equal(step1.visibleMessages.length, 12);
  assert.equal(step1.visibleMessages[0].id, 'm-17');
  assert.equal(step1.visibleMessages[11].id, 'm-28');
  assert.equal(step1.hiddenOlderCount, 16);
  assert.equal(step1.hasOlderMessages, true);
  assert.equal(step1.nextVisibleCount, 20);

  // 2. First scroll up: reveals 8 older messages (now 20 visible: m-9 through m-28)
  const step2 = computeVisibleMessageWindow(
    allMessages,
    step1.nextVisibleCount,
    SCROLL_UP_LOAD_BATCH_SIZE
  );
  assert.equal(step2.visibleMessages.length, 20);
  assert.equal(step2.visibleMessages[0].id, 'm-9');
  assert.equal(step2.hiddenOlderCount, 8);
  assert.equal(step2.hasOlderMessages, true);
  assert.equal(step2.nextVisibleCount, 28);

  // 3. Second scroll up: reveals remaining 8 messages (all 28 visible: m-1 through m-28)
  const step3 = computeVisibleMessageWindow(
    allMessages,
    step2.nextVisibleCount,
    SCROLL_UP_LOAD_BATCH_SIZE
  );
  assert.equal(step3.visibleMessages.length, 28);
  assert.equal(step3.visibleMessages[0].id, 'm-1');
  assert.equal(step3.hiddenOlderCount, 0);
  assert.equal(step3.hasOlderMessages, false);
});

test('evaluateChatComposerKeyDown maps Enter to send and Shift+Enter to newline', () => {
  // Plain Enter sends the message immediately
  assert.equal(evaluateChatComposerKeyDown({ key: 'Enter' }), 'send');
  // Ctrl + Enter / Cmd + Enter also send cleanly
  assert.equal(evaluateChatComposerKeyDown({ key: 'Enter', ctrlKey: true }), 'send');
  assert.equal(evaluateChatComposerKeyDown({ key: 'Enter', metaKey: true }), 'send');
  // Shift + Enter inserts a new line
  assert.equal(evaluateChatComposerKeyDown({ key: 'Enter', shiftKey: true }), 'newline');
  // IME composition does not trigger send
  assert.equal(
    evaluateChatComposerKeyDown({ key: 'Enter', isComposing: true }),
    'noop'
  );
  // Escape cancels inline edit/reply
  assert.equal(evaluateChatComposerKeyDown({ key: 'Escape' }), 'cancel');
});

test('isFocusComposerShortcut detects Ctrl+K and Cmd+K while ignoring modified or plain keys', () => {
  assert.equal(isFocusComposerShortcut({ key: 'k', ctrlKey: true }), true);
  assert.equal(isFocusComposerShortcut({ key: 'K', metaKey: true }), true);
  assert.equal(isFocusComposerShortcut({ key: 'k', ctrlKey: true, shiftKey: true }), false);
  assert.equal(isFocusComposerShortcut({ key: 'k' }), false);
});

test('extractFirstUrl and cleanExtractedUrl detect https, www, and bare creator URLs while stripping trailing punctuation', () => {
  assert.equal(
    extractFirstUrl('Check out my new build at https://pixel-racer.vercel.app/play!'),
    'https://pixel-racer.vercel.app/play'
  );
  assert.equal(
    extractFirstUrl('Visit www.itch.io/my-space-game, let me know what you think.'),
    'https://www.itch.io/my-space-game'
  );
  assert.equal(
    extractFirstUrl('Repo is live: github.com/buildbuds/engine-v2)'),
    'https://github.com/buildbuds/engine-v2'
  );
  assert.equal(cleanExtractedUrl('https://youtube.com/watch?v=abc123...'), 'https://youtube.com/watch?v=abc123');
});

test('resolveMessageLinkPreview always generates link previews for repeated links, in-text links, and edited links', () => {
  const repeatedUrl = 'https://buildbuds-quest.itch.io/cyber-runner';

  // 1st message sent with explicit linkUrl
  const firstMsgPreview = resolveMessageLinkPreview(
    { text: `First time sharing ${repeatedUrl}`, linkUrl: repeatedUrl },
    'game'
  );
  assert.ok(firstMsgPreview);
  assert.equal(firstMsgPreview.linkUrl, repeatedUrl);
  assert.equal(firstMsgPreview.linkCategory, 'game');
  assert.equal(firstMsgPreview.linkDomain, 'buildbuds-quest.itch.io');
  assert.ok(firstMsgPreview.coverImageUrl.length > 0);

  // 2nd message sent with the exact same URL pasted into text (even if linkUrl field wasn't stored)
  const secondMsgPreview = resolveMessageLinkPreview(
    { text: `Sending the link again for new members: ${repeatedUrl}!` },
    'other'
  );
  assert.ok(secondMsgPreview);
  assert.equal(secondMsgPreview.linkUrl, repeatedUrl);
  assert.equal(secondMsgPreview.linkCategory, 'game');
  assert.equal(secondMsgPreview.linkDomain, 'buildbuds-quest.itch.io');
  assert.equal(secondMsgPreview.linkTitle, firstMsgPreview.linkTitle);

  // Editing the link on an existing message regenerates the preview for the new destination
  const editedUrl = 'https://youtu.be/demo987';
  const editedPreview = generateLinkPreview(editedUrl, 'video');
  const resolvedAfterEdit = resolveMessageLinkPreview(
    {
      text: 'Updated link to video walkthrough',
      linkUrl: editedPreview.url,
      linkTitle: editedPreview.title,
      linkDescription: editedPreview.description,
      linkCategory: editedPreview.category,
      linkDomain: editedPreview.domain,
      coverImageUrl: editedPreview.defaultCoverUrl,
    },
    'other'
  );
  assert.ok(resolvedAfterEdit);
  assert.equal(resolvedAfterEdit.linkUrl, editedUrl);
  assert.equal(resolvedAfterEdit.linkCategory, 'video');
  assert.equal(resolvedAfterEdit.linkDomain, 'youtu.be');
});

test('normalizeCoverImageUrl remaps missing legacy card-*.png covers and empty covers to valid assets', () => {
  assert.equal(normalizeCoverImageUrl('/assets/aistudio/extracted/card-galaxy.png', 'game'), DEFAULT_COVERS.game);
  assert.equal(normalizeCoverImageUrl('/assets/aistudio/extracted/card-math.png', 'website'), DEFAULT_COVERS.website);
  assert.equal(normalizeCoverImageUrl('/assets/aistudio/extracted/card-eco.png', 'novel'), DEFAULT_COVERS.novel);
  assert.equal(normalizeCoverImageUrl('/assets/aistudio/extracted/card-pixel.png', 'other'), DEFAULT_COVERS.other);
  assert.equal(normalizeCoverImageUrl('', 'video'), DEFAULT_COVERS.video);
  assert.equal(
    normalizeCoverImageUrl('data:image/jpeg;base64,customCoverData', 'game'),
    'data:image/jpeg;base64,customCoverData'
  );
});

test('normalizeLinkKey canonicalizes http/https, www., trailing slash, case, and tracking params', () => {
  assert.equal(
    normalizeLinkKey('https://www.No-Escape-In-The-Game.vercel.app/?utm_source=chat&ref=1'),
    normalizeLinkKey('http://no-escape-in-the-game.vercel.app?ref=1')
  );
  assert.equal(
    normalizeLinkKey('https://itch.io/my-game/'),
    normalizeLinkKey('https://www.itch.io/my-game')
  );
});

test('inferCategoryFromHintText and resolveMessageLinkPreview route game links and website links into their categories', () => {
  assert.equal(inferCategoryFromHintText('Here are my game links for playtesting'), 'game');
  assert.equal(inferCategoryFromHintText('Check out my website links portfolio'), 'website');

  const resolvedGame = resolveMessageLinkPreview(
    {
      text: 'Game links: https://my-new-creation.vercel.app',
      linkTitle: 'Game links',
      linkUrl: 'https://my-new-creation.vercel.app',
    },
    'other'
  );
  assert.equal(resolvedGame?.linkCategory, 'game');

  const resolvedWebsite = resolveMessageLinkPreview(
    {
      text: 'Sharing my website links here https://portfolio-demo.vercel.app',
      linkTitle: 'Website links',
      linkUrl: 'https://portfolio-demo.vercel.app',
    },
    'other'
  );
  assert.equal(resolvedWebsite?.linkCategory, 'website');
});

test('findDuplicateLinkMessage and deduplicateSharedLinks prevent repeated links and preserve custom covers & max counts', () => {
  const messages = [
    {
      id: 'm1',
      channelId: 'general-chat',
      createdAtMillis: 1_000,
      text: 'Play this game!',
      linkUrl: 'https://no-escape.vercel.app/',
      linkTitle: 'No Escape',
      linkCategory: 'game' as const,
      coverImageUrl: 'data:image/jpeg;base64,customArt',
      threadCount: 2,
    },
    {
      id: 'm2',
      channelId: 'general-chat',
      createdAtMillis: 2_000,
      text: 'Replying with same link https://www.no-escape.vercel.app?utm_medium=share',
      linkUrl: 'https://www.no-escape.vercel.app?utm_medium=share',
      linkTitle: 'No Escape — Playable Build',
      linkCategory: 'game' as const,
      coverImageUrl: '/assets/aistudio/extracted/card-galaxy.png',
      threadCount: 5,
    },
    {
      id: 'm3',
      channelId: 'websites',
      createdAtMillis: 3_000,
      text: 'Check out my site',
      linkUrl: 'https://studio-portfolio.vercel.app',
      linkTitle: 'Website links',
      linkCategory: 'other' as const,
    },
  ];

  const dup = findDuplicateLinkMessage(messages, 'https://NO-ESCAPE.vercel.app', 'general-chat');
  assert.equal(dup?.id, 'm2');
  assert.equal(findDuplicateLinkMessage(messages, 'https://brand-new-url.com', 'general-chat'), null);

  const deduped = deduplicateSharedLinks(messages);
  assert.equal(deduped.length, 2);
  // Sorted newest first: m3 (website) then merged m2/m1 (game)
  assert.equal(deduped[0].linkCategory, 'website');
  assert.equal(deduped[1].duplicateCount, 2);
  assert.equal(deduped[1].coverImageUrl, 'data:image/jpeg;base64,customArt');
  assert.equal(deduped[1].threadCount, 5);
});

test('shouldShowScrollToBottomButton shows button only when scrolled up beyond threshold', () => {
  // At bottom
  assert.equal(shouldShowScrollToBottomButton(1200, 700, 500), false);
  // Slightly scrolled (80px <= 140px threshold)
  assert.equal(shouldShowScrollToBottomButton(1200, 620, 500), false);
  // Scrolled well above bottom (250px > 140px threshold)
  assert.equal(shouldShowScrollToBottomButton(1200, 450, 500), true);
});

test('Strict category separation keeps only game links in Games and only website links in Websites even with stale defaults', () => {
  const mixedMessages: DeduplicatableSharedLinkMessage[] = [
    // School website wrongly tagged as 'game' in an older session
    {
      id: 'w1',
      channelId: 'games',
      createdAtMillis: 1_000,
      text: 'Check out Golden Minds International School website',
      linkUrl: 'https://golden-minds.vercel.app',
      linkTitle: 'Golden Minds International School',
      linkCategory: 'game' as const,
    },
    // Website for a game studio (contains both "website" and "game", must resolve as website)
    {
      id: 'w2',
      channelId: 'general-chat',
      createdAtMillis: 2_000,
      text: 'Built a portfolio website for my game studio!',
      linkUrl: 'https://studio-hub.vercel.app',
      linkTitle: 'Studio Hub — Live Web App',
      linkCategory: 'game' as const,
    },
    // Playable game shared in general-chat whose old Firestore record defaulted to 'website'
    {
      id: 'g1',
      channelId: 'general-chat',
      createdAtMillis: 3_000,
      text: 'No escape is very scary and there are monsters',
      linkUrl: 'https://no-escape-in-the-game.vercel.app',
      linkTitle: 'No Escape — Live Web App',
      linkCategory: 'website' as const,
    },
    // Playable game described with "game links" in general-chat
    {
      id: 'g2',
      channelId: 'general-chat',
      createdAtMillis: 4_000,
      text: 'Game links: https://my-2d-quest.vercel.app',
      linkUrl: 'https://my-2d-quest.vercel.app',
      linkTitle: 'My 2d Quest — Live Web App',
      linkCategory: 'website' as const,
    },
    // YouTube video accidentally posted in #games
    {
      id: 'v1',
      channelId: 'games',
      createdAtMillis: 5_000,
      text: 'Gameplay devlog',
      linkUrl: 'https://youtu.be/demoVideo99',
      linkCategory: 'game' as const,
    },
    // Explicitly manually overridden category by user in Edit Link modal
    {
      id: 'g3',
      channelId: 'websites',
      createdAtMillis: 6_000,
      text: 'My custom creation',
      linkUrl: 'https://custom-engine.vercel.app',
      linkCategory: 'game' as const,
      categoryManuallySet: true,
    },
  ];

  const deduped = deduplicateSharedLinks(mixedMessages);
  const gamesOnly = deduped.filter((item) => item.linkCategory === 'game').map((i) => i.id);
  const websitesOnly = deduped.filter((item) => item.linkCategory === 'website').map((i) => i.id);
  const videosOnly = deduped.filter((item) => item.linkCategory === 'video').map((i) => i.id);

  assert.deepEqual(gamesOnly.sort(), ['g1', 'g2', 'g3']);
  assert.deepEqual(websitesOnly.sort(), ['w1', 'w2']);
  assert.deepEqual(videosOnly, ['v1']);
});

import {
  LONG_PRESS_DELAY_MS,
  LONG_PRESS_MOVE_TOLERANCE_PX,
  shouldCancelLongPress,
} from './haptics';
import {
  hasDispatchedNotificationTag,
  markNotificationTagDispatched,
} from './notifications';

test('Mobile tap-and-hold long press cancels when finger moves for scrolling or swipe-to-reply', () => {
  assert.equal(LONG_PRESS_DELAY_MS, 400);
  // Small finger jitter within tolerance keeps long-press active
  assert.equal(shouldCancelLongPress(120, 300, 124, 305), false);
  // Horizontal drag (swipe-to-reply) beyond tolerance cancels long-press immediately
  assert.equal(
    shouldCancelLongPress(120, 300, 120 + LONG_PRESS_MOVE_TOLERANCE_PX + 2, 300),
    true
  );
  // Vertical scroll beyond tolerance cancels long-press immediately
  assert.equal(
    shouldCancelLongPress(120, 300, 120, 300 + LONG_PRESS_MOVE_TOLERANCE_PX + 2),
    true
  );
});

test('markNotificationTagDispatched deduplicates global and hub notification tags', () => {
  const uniqueTag = `buildbuds-msg-test-${Date.now()}`;
  assert.equal(hasDispatchedNotificationTag(uniqueTag), false);
  assert.equal(markNotificationTagDispatched(uniqueTag), true);
  assert.equal(hasDispatchedNotificationTag(uniqueTag), true);
  // Second attempt with the exact same tag is ignored so user never receives duplicate push alerts
  assert.equal(markNotificationTagDispatched(uniqueTag), false);
});
import {
  buildPublicMemberProfileSummary,
  formatMemberJoinDate,
} from './memberProfile';

test('buildPublicMemberProfileSummary normalizes general member details without exposing private PII', () => {
  const summary = buildPublicMemberProfileSummary({
    uid: 'student-42',
    displayName: 'Jaystarbliss',
    role: 'moderator',
    schoolName: 'Horizon Tech Academy',
    gradeLevel: 'Grade 9',
    primaryInterest: '3D Games & Physics',
    createdAt: '2025-09-10T12:00:00.000Z',
    isOnline: true,
    activeChannelName: 'games',
  });

  assert.equal(summary.uid, 'student-42');
  assert.equal(summary.displayName, 'Jaystarbliss');
  assert.equal(summary.role, 'moderator');
  assert.equal(summary.roleLabel, 'Moderator');
  assert.equal(summary.isVerifiedStudent, true);
  assert.equal(summary.schoolName, 'Horizon Tech Academy');
  assert.equal(summary.gradeLevel, 'Grade 9');
  assert.equal(summary.primaryInterest, '3D Games & Physics');
  assert.equal(summary.isOnline, true);
  assert.equal(summary.activeChannelName, 'games');
  assert.ok(!('email' in summary));
  assert.ok(formatMemberJoinDate(summary.createdAt).includes('2025'));
});

test('validateVercelGameUrl strictly accepts https://game-name.vercel.app links and rejects others', () => {
  const valid1 = validateVercelGameUrl('https://no-escape-in-the-game.vercel.app');
  assert.equal(valid1.valid, true);
  assert.equal(valid1.normalizedUrl, 'https://no-escape-in-the-game.vercel.app');

  const validWithPath = validateVercelGameUrl('https://Pixel-Quest.vercel.app/?level=2');
  assert.equal(validWithPath.valid, true);
  assert.equal(validWithPath.normalizedUrl, 'https://pixel-quest.vercel.app?level=2');

  assert.equal(validateVercelGameUrl('').valid, false);
  assert.equal(validateVercelGameUrl('http://my-game.vercel.app').valid, false);
  assert.equal(validateVercelGameUrl('https://my-game.itch.io').valid, false);
  assert.equal(validateVercelGameUrl('https://sub.my-game.vercel.app').valid, false);
  assert.equal(validateVercelGameUrl('https://vercel.app').valid, false);
  assert.equal(validateVercelGameUrl('my-game.vercel.app').valid, false);
});

test('resolveMentionedTargets extracts @all and matched usernames case-insensitively while ignoring self', () => {
  const directory = [
    { uid: 'u1', displayName: 'Jaystarbliss' },
    { uid: 'u2', displayName: 'Adaeze Okafor' },
    { uid: 'u3', displayName: 'Munachimso' },
  ];

  const result = resolveMentionedTargets(
    'Hey @jaystarbliss and @Adaeze Okafor check out this build! Cc @all',
    directory,
    'u3'
  );
  assert.equal(result.mentionAll, true);
  assert.deepEqual(result.mentionedUids.sort(), ['u1', 'u2']);

  // Mentioning self is excluded
  const selfOnly = resolveMentionedTargets('Ping @Munachimso', directory, 'u3');
  assert.equal(selfOnly.mentionAll, false);
  assert.deepEqual(selfOnly.mentionedUids, []);
});

test('computeChannelUnreadState tracks unread and @mention badges per channel across all channels', () => {
  const activityMap = {
    'general-chat': {
      channelId: 'general-chat',
      lastMessageAtMillis: 5_000,
      lastMessageAuthorId: 'u2',
      lastMentionedUids: [],
      lastMentionAll: false,
    },
    'custom-showcase': {
      channelId: 'custom-showcase',
      lastMessageAtMillis: 8_000,
      lastMessageAuthorId: 'u2',
      lastMentionedUids: ['u1'],
      lastMentionAll: false,
    },
    announcements: {
      channelId: 'announcements',
      lastMessageAtMillis: 9_000,
      lastMessageAuthorId: 'u2',
      lastMentionedUids: [],
      lastMentionAll: true,
    },
    games: {
      channelId: 'games',
      lastMessageAtMillis: 10_000,
      lastMessageAuthorId: 'u1',
      lastMentionedUids: ['u2'],
      lastMentionAll: false,
    },
  };

  const lastSeenMap = {
    'general-chat': 6_000, // already seen
    'custom-showcase': 4_000, // unread + direct @mention
    announcements: 3_000, // unread + @all mention
    games: 1_000,
  };

  assert.deepEqual(
    computeChannelUnreadState('general-chat', activityMap, lastSeenMap, 'u1', 'random'),
    { hasUnread: false, hasMention: false }
  );
  assert.deepEqual(
    computeChannelUnreadState('custom-showcase', activityMap, lastSeenMap, 'u1', 'general-chat'),
    { hasUnread: true, hasMention: true }
  );
  assert.deepEqual(
    computeChannelUnreadState('announcements', activityMap, lastSeenMap, 'u1', 'general-chat'),
    { hasUnread: true, hasMention: true }
  );
  // Own message never triggers unread badge
  assert.deepEqual(
    computeChannelUnreadState('games', activityMap, lastSeenMap, 'u1', 'general-chat'),
    { hasUnread: false, hasMention: false }
  );
  // Active channel currently being viewed never shows unread badge
  assert.deepEqual(
    computeChannelUnreadState('custom-showcase', activityMap, lastSeenMap, 'u1', 'custom-showcase'),
    { hasUnread: false, hasMention: false }
  );
});

test('reconcileChannelMessagesAfterSnapshot permanently excludes deleted messages across live and cached states', () => {
  const cached = [
    { id: 'm1', channelId: 'general-chat', createdAtMillis: 1000 },
    { id: 'm2', channelId: 'general-chat', createdAtMillis: 2000 },
    { id: 'm3', channelId: 'general-chat', createdAtMillis: 3000 },
    { id: 'other-ch', channelId: 'games', createdAtMillis: 3500 },
  ];

  // Authoritative live snapshot without m2 (deleted by another user): m2 must NEVER resurrect from cache
  const afterRemoteDelete = reconcileChannelMessagesAfterSnapshot({
    activeStreamId: 'general-chat',
    liveMessages: [
      { id: 'm1', channelId: 'general-chat', createdAtMillis: 1000 },
      { id: 'm3', channelId: 'general-chat', createdAtMillis: 3000 },
    ],
    cachedMessages: cached,
    deletedMessageIds: new Set(),
    fromCache: false,
    isTruncated: false,
  });
  assert.deepEqual(
    afterRemoteDelete.map((m) => m.id),
    ['m1', 'm3']
  );

  // Even when the last message in a channel is deleted (liveMessages === []), cache must clear cleanly
  const afterLastDeleted = reconcileChannelMessagesAfterSnapshot({
    activeStreamId: 'general-chat',
    liveMessages: [],
    cachedMessages: cached,
    deletedMessageIds: new Set(),
    fromCache: false,
    isTruncated: false,
  });
  assert.deepEqual(afterLastDeleted, []);

  // Even while reading from offline cache (`fromCache: true`), locally tombstoned IDs stay excluded
  const whileOfflineWithTombstone = reconcileChannelMessagesAfterSnapshot({
    activeStreamId: 'general-chat',
    liveMessages: [{ id: 'm1', channelId: 'general-chat', createdAtMillis: 1000 }],
    cachedMessages: cached,
    deletedMessageIds: new Set(['m2']),
    fromCache: true,
    isTruncated: false,
  });
  assert.deepEqual(
    whileOfflineWithTombstone.map((m) => m.id),
    ['m1', 'm3']
  );
});

test('reconcileShowcaseMessages and filterCachedChannelMessagesJson remove deleted items cleanly', () => {
  const prevShowcase = [
    { id: 'link-1', channelId: 'games', linkUrl: 'https://demo1.vercel.app', text: 'Game 1', createdAtMillis: 2000 },
    { id: 'link-2', channelId: 'games', linkUrl: 'https://demo2.vercel.app', text: 'Game 2', createdAtMillis: 1000 },
  ];
  const reconciled = reconcileShowcaseMessages({
    prevMessages: prevShowcase,
    liveLinkMessages: [prevShowcase[0]],
    deletedMessageIds: new Set(),
    fromCache: false,
    isTruncated: false,
  });
  assert.deepEqual(
    reconciled.map((m) => m.id),
    ['link-1']
  );

  const rawJson = JSON.stringify([
    { id: 'a', channelId: 'games' },
    { id: 'b', channelId: 'games' },
  ]);
  const filtered = JSON.parse(filterCachedChannelMessagesJson(rawJson, 'a')) as Array<{ id: string }>;
  assert.deepEqual(
    filtered.map((x) => x.id),
    ['b']
  );
});

test('parseHubDeepLinkParams extracts channel, sub-group stream, messageId, reportId, and reports tab', () => {
  assert.deepEqual(
    parseHubDeepLinkParams('/hub?channel=general-chat&stream=general-chat__group__grp42&messageId=msg-99&reportId=rep-7'),
    {
      channelId: 'general-chat',
      streamId: 'general-chat__group__grp42',
      subGroupId: 'grp42',
      messageId: 'msg-99',
      reportId: 'rep-7',
    }
  );

  assert.deepEqual(parseHubDeepLinkParams('/hub?channel=games&tab=reports'), {
    channelId: 'games',
    streamId: 'games',
    subGroupId: null,
    openReports: true,
  });

  assert.equal(parseHubDeepLinkParams('/community/posts/post-1'), null);
});

test('resolveStandaloneInitialRoute sends installed PWA launches straight to /community instead of / or /home', () => {
  assert.equal(resolveStandaloneInitialRoute('/', '', true), '/community');
  assert.equal(resolveStandaloneInitialRoute('/home', '', true), '/community');
  assert.equal(resolveStandaloneInitialRoute('/home/', '?tab=creations', true), '/community?tab=creations');
  assert.equal(resolveStandaloneInitialRoute('', '?app=1', true), '/community?app=1');
  assert.equal(resolveStandaloneInitialRoute('/hub', '?channel=games', true), '/hub?channel=games');
  assert.equal(resolveStandaloneInitialRoute('/', '', false), '/');
  assert.equal(resolveStandaloneInitialRoute('/home', '', false), '/home');
});

test('PWA install corner popup only appears on homepage when not dismissed or running standalone', () => {
  const memStore = new Map<string, string>();
  const mockStorage = {
    getItem: (key: string) => memStore.get(key) ?? null,
    setItem: (key: string, value: string) => {
      memStore.set(key, value);
    },
  };

  assert.equal(hasDismissedInstallPopup(mockStorage), false);
  assert.equal(
    shouldShowInstallCornerPopup({
      isLandingPage: true,
      isStandaloneAppMode: false,
      isInstalled: false,
      isDismissed: hasDismissedInstallPopup(mockStorage),
    }),
    true
  );

  // Never show when running inside standalone/installed app mode or non-landing pages
  assert.equal(
    shouldShowInstallCornerPopup({
      isLandingPage: true,
      isStandaloneAppMode: true,
      isInstalled: true,
      isDismissed: false,
    }),
    false
  );
  assert.equal(
    shouldShowInstallCornerPopup({
      isLandingPage: false,
      isStandaloneAppMode: false,
      isInstalled: false,
      isDismissed: false,
    }),
    false
  );

  // Persisting dismissal keeps popup closed across reloads
  persistInstallPopupDismissed(mockStorage);
  assert.equal(memStore.get(PWA_INSTALL_POPUP_DISMISSED_KEY), '1');
  assert.equal(hasDismissedInstallPopup(mockStorage), true);
  assert.equal(
    shouldShowInstallCornerPopup({
      isLandingPage: true,
      isStandaloneAppMode: false,
      isInstalled: false,
      isDismissed: hasDismissedInstallPopup(mockStorage),
    }),
    false
  );
});

test('Moderation report helpers resolve flagged member messages, sort newest-first, count open flags, and build jump URLs', () => {
  const reports = [
    {
      id: 'rep-old',
      messageId: 'user-uid2',
      channelId: 'general-chat',
      status: 'open',
      createdAt: '2025-11-10T10:00:00.000Z',
    },
    {
      id: 'rep-new',
      messageId: 'user-uid1',
      referencedMessageId: 'msg-bad-99',
      referencedChannelId: 'games__group__teamA',
      reportedUserId: 'uid1',
      channelId: 'games',
      streamId: 'games__group__teamA',
      status: 'open',
      createdAtMillis: 1_763_400_000_000,
    },
    {
      id: 'rep-closed',
      messageId: 'msg-55',
      reportedUserId: 'uid1',
      channelId: 'websites',
      status: 'resolved',
      createdAt: { toMillis: () => 1_763_450_000_000 },
    },
  ];

  const sorted = sortReportsNewestFirst(reports);
  assert.deepEqual(
    sorted.map((r) => r.id),
    ['rep-closed', 'rep-new', 'rep-old']
  );

  // Resolves offending message attached to a user report AND direct message reports
  assert.equal(resolveReportInspectMessageId(reports[1]), 'msg-bad-99');
  assert.equal(resolveReportInspectMessageId(reports[2]), 'msg-55');
  assert.equal(resolveReportInspectMessageId(reports[0]), null);

  // Extracts UID from either explicit reportedUserId or user-{uid}
  assert.equal(resolveReportTargetUserId(reports[0]), 'uid2');
  assert.equal(resolveReportTargetUserId(reports[1]), 'uid1');

  // Counts only open flags per user
  assert.deepEqual(groupOpenReportCountByUserId(reports), {
    uid1: 1,
    uid2: 1,
  });

  // Builds deep-link jump URLs for flagged members with attached messages, channel fallbacks, and public posts
  assert.equal(
    buildModerationReportJumpUrl(reports[1]),
    '/hub?channel=games&stream=games__group__teamA&messageId=msg-bad-99&reportId=rep-new'
  );
  assert.equal(
    buildModerationReportJumpUrl(reports[0]),
    '/hub?channel=general-chat&reportId=rep-old'
  );
  assert.equal(
    buildModerationReportJumpUrl({
      id: 'rep-pub',
      channelId: 'publicPosts/post-123',
      messageId: 'post:post-123',
    }),
    '/community/posts/post-123?reportId=rep-pub'
  );
});

test('resolveActiveStreamId derives stable sub-group stream IDs without collapsing to main channel', () => {
  assert.equal(resolveActiveStreamId('general-chat', null), 'general-chat');
  assert.equal(resolveActiveStreamId('general-chat', '   '), 'general-chat');
  assert.equal(
    resolveActiveStreamId('games', 'grp_team_alpha'),
    'games__group__grp_team_alpha'
  );
  assert.equal(
    resolveActiveStreamId('  websites ', ' sub-123 '),
    'websites__group__sub-123'
  );
  // Clamps very long sub-group IDs cleanly to 128 characters
  const longId = 'a'.repeat(150);
  const resolvedLong = resolveActiveStreamId('general-chat', longId);
  assert.equal(resolvedLong.length, 128);
  assert.ok(resolvedLong.startsWith('general-chat__group__'));
});

test('evaluateOnlinePresenceEntries strictly excludes stale historical docs, offline users, and invalid timestamps', () => {
  const now = 1_765_000_000_000;
  const entries = [
    // Stale historical presence doc from 10 minutes ago (e.g., loaded during cache -> server hydration)
    {
      uid: 'stale-user',
      displayName: 'Stale Builder',
      avatarColor: '#FFF025',
      activeChannelId: 'general-chat',
      serverLastSeenMillis: now - 10 * 60_000,
      rawIsTyping: false,
      lastTypingObservedMillis: 0,
      isOnline: true,
    },
    // User just past 65s TTL
    {
      uid: 'just-expired',
      displayName: 'Expired Builder',
      avatarColor: '#38BDF8',
      activeChannelId: 'general-chat',
      serverLastSeenMillis: now - (PRESENCE_ONLINE_TTL_MS + 5_000),
      rawIsTyping: false,
      lastTypingObservedMillis: 0,
      isOnline: true,
    },
    // User explicitly marked offline even with a fresh timestamp
    {
      uid: 'explicit-offline',
      displayName: 'Signed Out Builder',
      avatarColor: '#B11469',
      activeChannelId: 'general-chat',
      serverLastSeenMillis: now - 2_000,
      rawIsTyping: true,
      lastTypingObservedMillis: now - 1_000,
      isOnline: false,
    },
    // Missing server timestamp (0)
    {
      uid: 'no-ts',
      displayName: 'No Timestamp',
      avatarColor: '#10B981',
      activeChannelId: 'general-chat',
      serverLastSeenMillis: 0,
      rawIsTyping: false,
      lastTypingObservedMillis: 0,
      isOnline: true,
    },
    // Corrupt far-future timestamp (> 2 minutes ahead)
    {
      uid: 'future-corrupt',
      displayName: 'Corrupt Clock',
      avatarColor: '#A855F7',
      activeChannelId: 'general-chat',
      serverLastSeenMillis: now + 300_000,
      rawIsTyping: false,
      lastTypingObservedMillis: 0,
      isOnline: true,
    },
    // Genuinely active user within 65s TTL whose typing observation expired (>7s ago)
    {
      uid: 'active-user',
      displayName: 'Active Builder',
      avatarColor: '#FFF025',
      activeChannelId: 'games',
      serverLastSeenMillis: now - 12_000,
      rawIsTyping: true,
      lastTypingObservedMillis: now - 12_000,
      isOnline: true,
    },
  ];

  const live = evaluateOnlinePresenceEntries({
    entries,
    localNow: now,
    serverClockOffsetMs: 0,
  });

  assert.equal(live.length, 1);
  assert.equal(live[0].uid, 'active-user');
  assert.equal(live[0].isTyping, false);

  // With server clock 40s behind client (serverClockOffsetMs = -40_000), a server timestamp 4s before server-now is online and typing
  const skewedNow = now;
  const serverNow = skewedNow - 40_000;
  const skewedLive = evaluateOnlinePresenceEntries({
    entries: [
      {
        uid: 'skewed-online',
        displayName: 'Skewed Builder',
        avatarColor: '#FFF025',
        activeChannelId: 'general-chat',
        serverLastSeenMillis: serverNow - 4_000,
        rawIsTyping: true,
        lastTypingObservedMillis: skewedNow - 2_000,
        isOnline: true,
      },
    ],
    localNow: skewedNow,
    serverClockOffsetMs: -40_000,
  });
  assert.equal(skewedLive.length, 1);
  assert.equal(skewedLive[0].isTyping, true);
});

test('resolveMessageLinkPreview preserves real external og:image URLs and flags stock covers accurately', () => {
  const realOgUrl = 'https://res.cloudinary.com/demo/image/upload/v1/my-game-og.jpg';
  const withRealOg = resolveMessageLinkPreview(
    {
      text: 'Play my game https://my-awesome-game.netlify.app',
      linkUrl: 'https://my-awesome-game.netlify.app',
      coverImageUrl: realOgUrl,
    },
    'game'
  );
  assert.ok(withRealOg);
  assert.equal(withRealOg.coverImageUrl, realOgUrl);
  assert.equal(withRealOg.hasRealPreviewImage, true);
  assert.equal(isDefaultStockCover(realOgUrl), false);

  const withoutCover = resolveMessageLinkPreview(
    {
      text: 'Check https://plain-site.netlify.app',
      linkUrl: 'https://plain-site.netlify.app',
    },
    'website'
  );
  assert.ok(withoutCover);
  assert.equal(withoutCover.hasRealPreviewImage, false);
  assert.equal(isDefaultStockCover(DEFAULT_COVERS.website), true);
});

test('Link preview endpoint helpers block private/internal targets and extract real OG/Twitter/YouTube preview images', () => {
  // Blocked private & unsafe URLs
  assert.equal(validatePublicFetchUrlSyntax('http://localhost:3000/secret').valid, false);
  assert.equal(validatePublicFetchUrlSyntax('http://127.0.0.1/admin').valid, false);
  assert.equal(validatePublicFetchUrlSyntax('http://169.254.169.254/latest/meta-data/').valid, false);
  assert.equal(validatePublicFetchUrlSyntax('http://10.0.0.1/internal').valid, false);
  assert.equal(validatePublicFetchUrlSyntax('http://metadata.google.internal/').valid, false);
  assert.equal(validatePublicFetchUrlSyntax('javascript:alert(1)').valid, false);
  assert.equal(validatePublicFetchUrlSyntax('https://user:pass@example.com').valid, false);

  // Blocked IP ranges
  assert.equal(isPrivateOrReservedIp('127.0.0.1'), true);
  assert.equal(isPrivateOrReservedIp('10.24.0.8'), true);
  assert.equal(isPrivateOrReservedIp('169.254.169.254'), true);
  assert.equal(isPrivateOrReservedIp('192.168.1.5'), true);
  assert.equal(isPrivateOrReservedIp('::1'), true);
  assert.equal(isPrivateOrReservedIp('::ffff:127.0.0.1'), true);
  assert.equal(isPrivateOrReservedIp('1.1.1.1'), false);

  // Valid public URL syntax
  assert.equal(validatePublicFetchUrlSyntax('https://my-build.netlify.app/play').valid, true);

  // Extracts relative og:image and decodes HTML entities
  const ogResult = extractPreviewMetadataFromHtml(
    `<html><head>
      <title>Fallback Title</title>
      <meta property="og:title" content="Space Runner &amp; Friends" />
      <meta property="og:description" content="Built with Canvas &amp; TypeScript." />
      <meta property="og:image" content="/images/preview-card.png" />
    </head></html>`,
    'https://space-runner.netlify.app/game'
  );
  assert.equal(ogResult.title, 'Space Runner & Friends');
  assert.equal(ogResult.description, 'Built with Canvas & TypeScript.');
  assert.equal(ogResult.image, 'https://space-runner.netlify.app/images/preview-card.png');

  // Falls back cleanly to twitter:image
  const twitterResult = extractPreviewMetadataFromHtml(
    `<html><head>
      <meta name="twitter:image" content="https://cdn.example.com/card.webp" />
      <title>Demo Site</title>
    </head></html>`,
    'https://demo.example.com'
  );
  assert.equal(twitterResult.image, 'https://cdn.example.com/card.webp');
  assert.equal(twitterResult.title, 'Demo Site');

  // YouTube thumbnail fallback when page HTML has no og:image
  const ytResult = extractPreviewMetadataFromHtml(
    '<html><head><title>Build Buds Devlog</title></head></html>',
    'https://youtu.be/dQw4w9WgXcQ'
  );
  assert.equal(ytResult.image, 'https://i.ytimg.com/vi/dQw4w9WgXcQ/hqdefault.jpg');
});

test('createNewestFirstMessageId sorts newest messages strictly before older and legacy Base62 auto-IDs', () => {
  const olderId = createNewestFirstMessageId(1_765_000_000_000);
  const newerId = createNewestFirstMessageId(1_765_000_005_000);
  const sameMsIdA = createNewestFirstMessageId(1_765_000_005_000);
  const sameMsIdB = createNewestFirstMessageId(1_765_000_005_000);

  assert.ok(olderId.startsWith('-'), 'ID must start with ASCII "-"');
  assert.ok(newerId.startsWith('-'), 'ID must start with ASCII "-"');
  assert.notEqual(sameMsIdA, sameMsIdB, 'Two IDs in the same millisecond must be unique');

  // Lexicographic ascending sort (identical to Firestore __name__ ASC ordering)
  const legacyAutoIds = ['00000000000000000000', '9aBcDeFgHiJkLmNoPqRs', 'A1b2C3d4', 'z9Y8x7W6'];
  const sortedByFirestoreNameAsc = [...legacyAutoIds, olderId, newerId].sort();
  assert.equal(sortedByFirestoreNameAsc[0], newerId);
  assert.equal(sortedByFirestoreNameAsc[1], olderId);
});

test('getChatCalendarDayKey & formatChatDateDividerLabel produce WhatsApp-style date separators', () => {
  const now = new Date(2026, 11, 12, 14, 30, 0).getTime(); // Sat Dec 12, 2026 14:30 local
  const earlierToday = new Date(2026, 11, 12, 8, 5, 0).getTime();
  const yesterday = new Date(2026, 11, 11, 22, 15, 0).getTime();
  const threeDaysAgo = new Date(2026, 11, 9, 10, 0, 0).getTime(); // Wed Dec 9, 2026
  const tenDaysAgo = new Date(2026, 11, 2, 18, 0, 0).getTime(); // Dec 2, 2026

  assert.equal(getChatCalendarDayKey(now), '2026-12-12');
  assert.equal(getChatCalendarDayKey(yesterday), '2026-12-11');

  assert.equal(formatChatDateDividerLabel(earlierToday, now), 'Today');
  assert.equal(formatChatDateDividerLabel(yesterday, now), 'Yesterday');
  assert.equal(formatChatDateDividerLabel(threeDaysAgo, now), 'Wednesday');
  assert.equal(formatChatDateDividerLabel(tenDaysAgo, now), 'Dec 2, 2026');

  // Messages 2 minutes apart across midnight must NOT visually group together
  const beforeMidnight = new Date(2026, 11, 11, 23, 59, 0).getTime();
  const afterMidnight = new Date(2026, 11, 12, 0, 1, 0).getTime();
  assert.equal(
    shouldGroupWithPreviousMessage(
      { id: 'm1', channelId: 'general-chat', authorId: 'u1', createdAtMillis: beforeMidnight },
      { id: 'm2', channelId: 'general-chat', authorId: 'u1', createdAtMillis: afterMidnight }
    ),
    false
  );
});

test('computeFirstUnreadMessageIndex accurately detects unread divider boundary and ignores own messages', () => {
  const msgs = [
    { id: 'm1', authorId: 'u2', createdAtMillis: 1_000 },
    { id: 'm2', authorId: 'u1', createdAtMillis: 2_000 },
    { id: 'm3', authorId: 'u1', createdAtMillis: 3_000 }, // own message after lastRead
    { id: 'm4', authorId: 'u2', createdAtMillis: 4_000 }, // first unread from another builder
    { id: 'm5', authorId: 'u3', createdAtMillis: 5_000 }, // second unread
  ];

  // Brand-new device with no stored lastRead (0) -> no unread divider (scrolls straight to latest)
  assert.deepEqual(computeFirstUnreadMessageIndex(msgs, 0, 'u1'), {
    firstUnreadIndex: -1,
    firstUnreadMessageId: null,
    unreadCount: 0,
  });

  // Returning user with lastRead = 2_500 -> skips own m3, flags m4 & m5 (2 unread)
  assert.deepEqual(computeFirstUnreadMessageIndex(msgs, 2_500, 'u1'), {
    firstUnreadIndex: 3,
    firstUnreadMessageId: 'm4',
    unreadCount: 2,
  });

  // Caught up user -> 0 unread
  assert.deepEqual(computeFirstUnreadMessageIndex(msgs, 5_000, 'u1'), {
    firstUnreadIndex: -1,
    firstUnreadMessageId: null,
    unreadCount: 0,
  });
});

test('filterSubGroupsList filters sub-groups cleanly by name or description', () => {
  const groups = [
    { id: 'g1', name: 'Robotics Club', description: 'Arduino and sensors' },
    { id: 'g2', name: 'Pixel Art Squad', description: 'Sprites and shaders' },
    { id: 'g3', name: 'Web Builders', description: 'React and CSS craft' },
  ];

  assert.equal(filterSubGroupsList(groups, '').length, 3);
  assert.deepEqual(
    filterSubGroupsList(groups, 'pixel').map((g) => g.id),
    ['g2']
  );
  assert.deepEqual(
    filterSubGroupsList(groups, 'arduino').map((g) => g.id),
    ['g1']
  );
  assert.deepEqual(filterSubGroupsList(groups, 'nonexistent'), []);
});

test('Quota-optimized presence & typing intervals keep Firestore writes low while preserving online accuracy', () => {
  assert.ok(
    PRESENCE_HEARTBEAT_INTERVAL_MS >= 60_000,
    `Expected heartbeat >= 60s to prevent write spikes, got ${PRESENCE_HEARTBEAT_INTERVAL_MS}`
  );
  assert.ok(
    PRESENCE_ONLINE_TTL_MS > PRESENCE_HEARTBEAT_INTERVAL_MS * 2,
    'Online TTL must exceed 2x heartbeat interval so active users never flicker offline'
  );
  assert.ok(
    PRESENCE_TYPING_WRITE_THROTTLE_MS >= 5_000,
    'Typing writes should be throttled to >= 5s'
  );
  assert.ok(
    PRESENCE_TYPING_TTL_MS > PRESENCE_TYPING_WRITE_THROTTLE_MS,
    'Typing display TTL must exceed typing write throttle'
  );
});




