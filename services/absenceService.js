const { promisify } = require('util');

class AbsenceService {
  constructor(database) {
    this.db = database;
    // Convert callback-based methods to promise-based
    // Note: getAllAbsences needs special handling due to optional parameter
    this.replaceAbsences = promisify(this.db.replaceAbsences.bind(this.db));
    this.deleteAbsence = promisify(this.db.deleteAbsence.bind(this.db));
    this.getAbsencesForDateRange = promisify(this.db.getAbsencesForDateRange.bind(this.db));
    this.isMemberAbsentForSlot = promisify(this.db.isMemberAbsentForSlot.bind(this.db));
  }

  // Custom promisified version of getAllAbsences to handle optional fromDate parameter
  getAllAbsences(fromDate = null) {
    return new Promise((resolve, reject) => {
      this.db.getAllAbsences(fromDate, (err, rows) => {
        if (err) reject(err);
        else resolve(rows);
      });
    });
  }

  async createAbsence(memberId, startDate, endDate, startSlot = 'ouverture', endSlot = 'fermeture') {
    try {
      // Validate dates
      const start = new Date(startDate);
      const end = new Date(endDate);
      
      if (start > end) {
        throw new Error('Start date must be before or equal to end date');
      }

      // Validate slots (slotIndex throws on anything but ouverture/fermeture)
      this.slotIndex(startDate, startSlot);
      this.slotIndex(endDate, endSlot);

      // Validate slot configuration for same-day absences
      if (startDate === endDate && startSlot === 'fermeture' && endSlot === 'ouverture') {
        throw new Error('Invalid slot configuration: cannot start at closing and end at opening on the same day');
      }

      // Get all existing absences for this member
      const allAbsences = await this.getAllAbsences();
      const memberAbsences = allAbsences.filter(a => a.member_id === memberId);

      // Find overlapping or adjacent absences
      const { mergedPeriod, overlappingIds } = this.findOverlapsAndMerge(
        memberAbsences, 
        startDate, 
        endDate, 
        startSlot, 
        endSlot
      );

      // Replace the overlapping absences with the merged one, atomically
      return await this.replaceAbsences(
        overlappingIds,
        memberId,
        mergedPeriod.startDate,
        mergedPeriod.endDate,
        mergedPeriod.startSlot,
        mergedPeriod.endSlot
      );
    } catch (error) {
      throw new Error(`Failed to create absence: ${error.message}`);
    }
  }

  // Helper method to find overlaps and merge periods
  findOverlapsAndMerge(existingAbsences, newStartDate, newEndDate, newStartSlot, newEndSlot) {
    const overlappingAbsences = [];
    const slotOrder = { 'ouverture': 1, 'fermeture': 2 };

    // Find all overlapping or adjacent absences
    for (const absence of existingAbsences) {
      if (this.isOverlappingOrAdjacent(absence, newStartDate, newEndDate, newStartSlot, newEndSlot)) {
        overlappingAbsences.push(absence);
      }
    }

    // Start with the new absence period
    let mergedStartDate = newStartDate;
    let mergedEndDate = newEndDate;
    let mergedStartSlot = newStartSlot;
    let mergedEndSlot = newEndSlot;

    // Merge all overlapping periods
    for (const absence of overlappingAbsences) {
      // Determine the earliest start
      if (absence.start_date < mergedStartDate || 
          (absence.start_date === mergedStartDate && slotOrder[absence.start_slot] < slotOrder[mergedStartSlot])) {
        mergedStartDate = absence.start_date;
        mergedStartSlot = absence.start_slot;
      }

      // Determine the latest end
      if (absence.end_date > mergedEndDate || 
          (absence.end_date === mergedEndDate && slotOrder[absence.end_slot] > slotOrder[mergedEndSlot])) {
        mergedEndDate = absence.end_date;
        mergedEndSlot = absence.end_slot;
      }
    }

    return {
      mergedPeriod: {
        startDate: mergedStartDate,
        endDate: mergedEndDate,
        startSlot: mergedStartSlot,
        endSlot: mergedEndSlot
      },
      overlappingIds: overlappingAbsences.map(a => a.id)
    };
  }

  // Helper method to check if two absence periods overlap or are adjacent
  isOverlappingOrAdjacent(existingAbsence, newStartDate, newEndDate, newStartSlot, newEndSlot) {
    const existingStart = this.slotIndex(existingAbsence.start_date, existingAbsence.start_slot);
    const existingEnd = this.slotIndex(existingAbsence.end_date, existingAbsence.end_slot);
    const newStart = this.slotIndex(newStartDate, newStartSlot);
    const newEnd = this.slotIndex(newEndDate, newEndSlot);

    // Two periods touch when one starts on the half-day right after the other ends
    return newStart <= existingEnd + 1 && existingStart <= newEnd + 1;
  }

  // Position of a half-day on a single timeline: two slots per day, ouverture before fermeture
  slotIndex(date, slot) {
    if (slot !== 'ouverture' && slot !== 'fermeture') {
      throw new Error(`Invalid slot: ${slot}`);
    }
    const dayNumber = Date.parse(date) / (24 * 60 * 60 * 1000); // 'YYYY-MM-DD' parses as UTC midnight
    return dayNumber * 2 + (slot === 'fermeture' ? 1 : 0);
  }

  // Helper method to merge two absence periods
  mergePeriods(period1, period2) {
    const slotOrder = { 'ouverture': 1, 'fermeture': 2 };
    
    // Determine the earliest start
    let mergedStartDate = period1.start_date;
    let mergedStartSlot = period1.start_slot;
    
    if (period2.start_date < mergedStartDate || 
        (period2.start_date === mergedStartDate && slotOrder[period2.start_slot] < slotOrder[mergedStartSlot])) {
      mergedStartDate = period2.start_date;
      mergedStartSlot = period2.start_slot;
    }

    // Determine the latest end
    let mergedEndDate = period1.end_date;
    let mergedEndSlot = period1.end_slot;
    
    if (period2.end_date > mergedEndDate || 
        (period2.end_date === mergedEndDate && slotOrder[period2.end_slot] > slotOrder[mergedEndSlot])) {
      mergedEndDate = period2.end_date;
      mergedEndSlot = period2.end_slot;
    }

    return {
      start_date: mergedStartDate,
      end_date: mergedEndDate,
      start_slot: mergedStartSlot,
      end_slot: mergedEndSlot
    };
  }

  async getAbsences(fromDate = null) {
    try {
      const absences = await this.getAllAbsences(fromDate);
      return absences;
    } catch (error) {
      throw new Error(`Failed to fetch absences: ${error.message}`);
    }
  }

  async removeAbsence(id) {
    try {
      await this.deleteAbsence(id);
      return { success: true };
    } catch (error) {
      throw new Error(`Failed to delete absence: ${error.message}`);
    }
  }

  async getAbsencesForWeek(startDate, endDate) {
    try {
      const absences = await this.getAbsencesForDateRange(startDate, endDate);
      return absences;
    } catch (error) {
      throw new Error(`Failed to fetch absences for date range: ${error.message}`);
    }
  }

  // Check if a member is absent on a specific date
  async isMemberAbsent(memberId, date) {
    try {
      const absences = await this.getAbsencesForDateRange(date, date);
      return absences.some(absence => absence.member_id === memberId);
    } catch (error) {
      throw new Error(`Failed to check member absence: ${error.message}`);
    }
  }

  // Check if a member is absent for a specific slot
  async isMemberAbsentForSpecificSlot(memberId, date, slot) {
    try {
      return await this.isMemberAbsentForSlot(memberId, date, slot);
    } catch (error) {
      throw new Error(`Failed to check member slot absence: ${error.message}`);
    }
  }

  // Get absent members for a specific date with calculated slot information
  async getAbsentMembersForDate(date) {
    try {
      const absences = await this.getAbsencesForDateRange(date, date);
      return absences.map(absence => {
        let absence_slots;
        
        // Determine which slots are covered by this absence
        if (absence.start_date < date && absence.end_date > date) {
          absence_slots = 'both'; // Multi-day absence covers all slots
        } else if (absence.start_date === date && absence.end_date === date) {
          // Same day absence - check slot coverage
          if (absence.start_slot === 'ouverture' && absence.end_slot === 'fermeture') {
            absence_slots = 'both';
          } else if (absence.start_slot === absence.end_slot) {
            absence_slots = absence.start_slot;
          } else {
            absence_slots = 'both'; // Different slots means full day
          }
        } else if (absence.start_date === date) {
          // Starts on this date
          absence_slots = absence.start_slot === 'ouverture' ? 'both' : 'fermeture';
        } else if (absence.end_date === date) {
          // Ends on this date
          absence_slots = absence.end_slot === 'fermeture' ? 'both' : 'ouverture';
        } else {
          absence_slots = 'both';
        }

        return {
          id: absence.member_id,
          member_id: absence.member_id,
          first_name: absence.first_name,
          last_name: absence.last_name,
          member_name: absence.member_name,
          absence_slots,
          start_date: absence.start_date,
          end_date: absence.end_date,
          start_slot: absence.start_slot,
          end_slot: absence.end_slot
        };
      });
    } catch (error) {
      throw new Error(`Failed to get absent members for date: ${error.message}`);
    }
  }
}

module.exports = AbsenceService;