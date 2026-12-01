// SPDX-License-Identifier: AGPL-3.0-or-later

/** The Room's backlog is full: the message was not handed to it. The contact gets the usual error reply. */
export class RoomBacklogFullError extends Error {
  constructor(instanceSlug: string) {
    super(`the Room of ${instanceSlug} has a full backlog: message not queued`);
    this.name = "RoomBacklogFullError";
  }
}

/**
 * Queuing the message for the Room failed (the database): the message was not
 * handed to it. The turn fails without a reply to the contact, so whoever
 * accepted the message can hand it over again; queuing it twice is harmless
 * when the run carries its deliveries (`queueHumanMessage`'s key).
 */
export class RoomHandOffError extends Error {
  constructor(instanceSlug: string, cause: unknown) {
    super(`queuing a message for the Room of ${instanceSlug} failed`, { cause });
    this.name = "RoomHandOffError";
  }
}
