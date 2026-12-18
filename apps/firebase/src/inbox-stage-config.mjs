export const inboxStageProject = 'lxi-data-https-stg-261119-e3d7';
export const inboxStageServiceAccount = 'lxi-https-stage-runtime@lxi-data-https-stg-261119-e3d7.iam.gserviceaccount.com';

export const inboxStageFunctions = [
  'teamsPresenceApi', 'onPresenceRepair', 'onPresenceMembershipChange', 'sweepTeamPresence',
  'botHostDelivery', 'onBotHostFollowup', 'onBotHostGroupReady', 'onBotHostChange',
  'inboxWork', 'inboxMaintenance',
  'inboxApi', 'teamsApi', 'pushApi',
  'pruneNotifications', 'prunePushRegistrations', 'pruneTeamUploads', 'sweepInboxWork',
  'onNotificationOfferRemoved', 'onInboxNotice', 'onInboxReadBatch', 'onInboxBootstrap',
  'onInboxSourceBinding', 'onInboxAssistantConsent', 'onFriendChatUpdated', 'onFriendChatRead',
  'onTeamMembershipCleanup', 'sweepTeamMembershipCleanups',
  ...['Team', 'Service'].flatMap(scope =>
    ['Conversation', 'Read', 'Member', 'Task', 'Policy', 'BotPolicy'].map(kind => 'onInbox' + scope + kind))
];
