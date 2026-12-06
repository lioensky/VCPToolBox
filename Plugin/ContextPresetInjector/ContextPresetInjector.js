const { initialize, getActivePreset } = require('./store');
const { setDialoguePreset } = require('../../modules/contextDialogue');
module.exports = {
  initialize,
  getActivePreset,
  processMessages(messages, { dialoguePreset } = {}) {
    if (dialoguePreset?.requested) setDialoguePreset(dialoguePreset, dialoguePreset.preset);
    return messages;
  },
};
