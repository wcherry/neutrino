/** Whether this account's devices look for the people in its photos (`lib/people`). */
import { usePreference } from '@neutrino/preferences';

export function usePhotoSettings() {
  const [autoFaceDetect, setAutoFaceDetect] = usePreference('photos.autoFaceDetect');
  return { autoFaceDetect, setAutoFaceDetect };
}
