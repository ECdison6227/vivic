import { MapsError } from './client.js';
import { coordinate, geocode, isCoordinateText, latLng, mapLink, requiredText } from './places.js';

const linkModes = { driving: 'drive', walking: 'walk', transit: 'bus' };
export const modes = ['driving', 'walking', 'bicycling', 'transit'];
const serviceNotes = {
  300: '正常运营',
  301: '可能错过末班车，请确认末班车时间。',
  302: '首班车尚未发出，请确认发车时间。',
};

function endpoint(value) {
  if (typeof value === 'string' && !isCoordinateText(value)) return { address: requiredText(value, '路线起终点') };
  return { location: coordinate(value) };
}

function transitSummary(segments) {
  const steps = [];
  const lines = [];
  const transfers = [];
  for (const segment of segments) {
    if (segment.mode === 'TRANSIT') {
      const options = segment.lines ?? [];
      const line = options.find(l => Number(l.running_status) === 300)
        ?? options.find(l => Number(l.running_status) !== 303);
      if (!line) return null;
      // 同段备选线路上下车站相同，腾讯可能只在首项给出站名。
      const ride = {
        name: line.title, getOn: line.geton?.title ?? options[0].geton?.title,
        getOff: line.getoff?.title ?? options[0].getoff?.title, stops: line.station_count,
        runningStatus: line.running_status, serviceNote: serviceNotes[line.running_status],
      };
      const previous = lines.at(-1);
      if (previous) transfers.push({ from: previous.name, exitStation: previous.getOff, to: ride.name, boardStation: ride.getOn });
      lines.push(ride);
      steps.push({ mode: 'transit', ...ride, instruction: segment.instruction });
    } else if (segment.mode === 'OTHER') {
      steps.push({ instruction: segment.instruction, distanceMeters: segment.distance });
    } else if (segment.mode === 'WALKING') {
      steps.push({ mode: 'walking', instruction: segment.instruction || '步行', distanceMeters: segment.distance });
    }
  }
  return { steps: steps.slice(0, 8), lines, transfers };
}

export async function route(client, { from, to, mode = 'driving' }) {
  if (!modes.includes(mode)) throw new MapsError('出行方式须为 driving、walking、bicycling 或 transit。');
  const endpoints = [endpoint(from), endpoint(to)];
  const [start, end] = await Promise.all(endpoints.map(p => p.address ? geocode(client, p) : p));
  const params = { from: latLng(start.location), to: latLng(end.location) };
  const response = await client.route(mode, params.from, params.to);
  const routes = response.result?.routes;
  if (!routes?.length) throw new MapsError(`${client.name}未找到可用路线，请确认起终点或更换出行方式。`);
  for (const candidate of routes) {
    const segments = candidate.steps ?? [];
    const summary = mode === 'transit' ? transitSummary(segments) : {
      steps: segments.slice(0, 8).map(step => ({
        instruction: step.instruction || step.road_name, distanceMeters: step.distance,
      })),
    };
    if (!summary) continue;
    if (client.source === 'tencent' && (!Number.isFinite(candidate.distance) || !Number.isFinite(candidate.duration))) {
      throw new MapsError('腾讯地图未返回路线里程或用时。');
    }
    const result = { mode, distanceMeters: candidate.distance, durationMinutes: candidate.duration, ...summary };
    if (linkModes[mode]) {
      result.mapUrl = mapLink('routeplan', {
        type: linkModes[mode], from: start.address ?? '起点', fromcoord: params.from,
        to: end.address ?? '终点', tocoord: params.to,
      });
    }
    return result;
  }
  throw new MapsError('公交方案中有路段停运（303）或缺少可乘线路，请更换出发时间或出行方式。');
}
