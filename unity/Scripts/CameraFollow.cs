using UnityEngine;

/// <summary>Smooth chase camera. Press C (or call CycleMode) to switch between
/// chase / far / low views. Clients interpolate remote cars; the local car is
/// predicted, so the camera follows the predicted transform.</summary>
public class CameraFollow : MonoBehaviour
{
    public Transform target;
    public int mode; // 0 chase, 1 far, 2 low

    static readonly Vector3[] Offsets = { new Vector3(0f, 3.6f, -9.5f), new Vector3(0f, 6.5f, -15f), new Vector3(0f, 2.0f, -5.6f) };

    public void CycleMode() => mode = (mode + 1) % Offsets.Length;

    void Update()
    {
        if (Input.GetKeyDown(KeyCode.C)) CycleMode();
        if (target == null) return;

        Vector3 off = Offsets[Mathf.Clamp(mode, 0, Offsets.Length - 1)];
        Vector3 desired = target.TransformPoint(off);
        transform.position = Vector3.Lerp(transform.position, desired, 1f - Mathf.Exp(-5.5f * Time.deltaTime));
        Vector3 look = target.position + target.forward * 7f + Vector3.up * 1.4f;
        transform.LookAt(look);
    }
}
