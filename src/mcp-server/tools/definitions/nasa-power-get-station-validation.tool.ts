/** @fileoverview Daily station validation through NASA PRUVE. @module mcp-server/tools/definitions/nasa-power-get-station-validation.tool */
import { tool } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { formatFaithfully } from '@/services/canvas/format.js';
import {
  datasetLimitRecovery,
  RECOVERIES,
  STATION_REJECTION_RECOVERY,
} from '@/services/power/errors.js';
import { getPowerService } from '@/services/power/power-service.js';
import { StationValidationSchema } from '@/services/power/station-validation.js';
import { StationRequestSchema } from '@/services/power/types.js';

/** Compare a single daily variable against a ground network without returning plot data. */
export const getStationValidationTool = tool('nasa_power_get_station_validation', {
  title: 'Compare NASA POWER with a ground station',
  description:
    'Compare daily POWER values at a ground station with observations from that station using NASA PRUVE. NASA selects the station, which may be hundreds of kilometers away. Check distanceKm and powerCell before applying the results to the requested point. Use T2M, T2MDEW or WS10M_MAX for NOAA, ALLSKY_SFC_SW_DWN, ALLSKY_SFC_SW_DNI, ALLSKY_SFC_SW_DIFF or ALLSKY_SFC_LW_DWN for BSRN, and AOD_55, AOD_84 or PW for AERONET. Station records can end well before the latest POWER data. Returns means, bias (POWER minus station), RMSE, mean absolute deviation, r² and Pearson correlation.',
  annotations: { readOnlyHint: true, openWorldHint: true },
  input: StationRequestSchema,
  output: StationValidationSchema,
  errors: [
    {
      reason: 'unsupported_parameter',
      code: JsonRpcErrorCode.ValidationError,
      when: 'The daily PRUVE station catalog omits this parameter',
      recovery: 'Select one of the listed daily station parameters.',
      thrownBy: 'service',
    },
    {
      reason: 'invalid_window',
      code: JsonRpcErrorCode.ValidationError,
      when: 'Dates are reversed or outside joint station and POWER coverage',
      recovery: RECOVERIES.invalid_window,
      thrownBy: 'service',
    },
    {
      reason: 'upstream_rejected',
      code: JsonRpcErrorCode.ValidationError,
      when: 'NASA rejects the daily station request',
      recovery: STATION_REJECTION_RECOVERY,
      thrownBy: 'service',
    },
    {
      reason: 'upstream_rate_limited',
      code: JsonRpcErrorCode.RateLimited,
      when: 'NASA rate limits the request',
      recovery: RECOVERIES.upstream_rate_limited,
      retryable: true,
      thrownBy: 'service',
    },
    {
      reason: 'request_queue_full',
      code: JsonRpcErrorCode.RateLimited,
      when: 'Source scheduling capacity is exhausted',
      recovery: RECOVERIES.request_queue_full,
      retryable: true,
      thrownBy: 'service',
    },
    {
      reason: 'dataset_limit',
      code: JsonRpcErrorCode.ValidationError,
      when: 'The PRUVE response exceeds the decoded body limit',
      recovery: datasetLimitRecovery('bodyBytes', 'station_validation'),
      thrownBy: 'service',
    },
  ],
  handler(input, ctx) {
    return getPowerService().stationValidation(input, ctx);
  },
  format: formatFaithfully,
});
